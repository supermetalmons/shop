import {
  writeDiscountMerkleJson,
  prepareInitDropInputs,
  validateDeploymentDiscountRoots,
  validateDiscountMerkleDatasetForDeploy,
  finalizeDiscountMerkleAndDeploymentRegistry,
} from './shared/deploymentDiscounts.ts';
import { requireDiscountMerkleDatasetIdentity } from './shared/discountMerkleDataset.ts';
import {
  BOX_MINTER_INITIALIZER,
  boxMinterConfigPda,
  decodeBoxMinterConfigForDeployPreflight,
  assertExistingConfigMatchesResume,
  buildSplitPaymentsV1CapabilityIx,
  buildInitializeIx,
  buildInitializeSplitPaymentsV1Ix,
} from './shared/boxMinterDeployment.ts';
import { openDropJournal, deploymentDigest } from './shared/dropDeploymentJournal.ts';
import { deployDropResources, planDropResources, preflightDropCollection } from './shared/dropResources.ts';
import { ensureFreshDropProgram, prepareFreshProgramKeypair } from './shared/freshDropProgram.ts';
import { checkedReceiptTreeSpace } from './shared/receiptTree.ts';
import {
  assertReceiptPoolDeploymentMatchesSpec,
  validateReceiptPoolDeployment,
} from './shared/receiptPoolDeployment.ts';
import { retryRpcRead } from './shared/solanaRpcRead.ts';
import { requireIntegerInRange, requireDiscountMintsPerWallet, validateBoxMinterInitInputs } from './shared/deploymentInputValidation.ts';
import { registerDeploymentCleanup } from './shared/deploymentCleanup.ts';
import { createSolanaBuildWorkspace } from './shared/solanaBuild.ts';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { createHash } from 'crypto';
import { isDeepStrictEqual } from 'node:util';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawnSync } from 'child_process';

import { deploymentInputCheck, loadNewDropConfigById, newDropConfigUsage } from './shared/newDropLoader.ts';
import type { NewDropOnchainConfig, SolanaCluster } from './shared/newDropConfig.ts';
import { parsePrivateKeyInput, promptMaskedInput } from './shared/interactive.ts';
import {
  parseCollectionRoyaltyCreators,
  type MplCoreRoyaltyCreator,
} from './shared/mplCoreCollection.ts';
import {
  acquireDeploymentRegistryMutationLock,
  DeploymentRegistryPostCommitVerificationError,
  normalizeDropBase,
  normalizeDropId,
  normalizeDropSalesMode,
  normalizeAndValidateDropId,
  DEPLOYMENT_MANIFEST_PATH,
  readDeploymentDropRegistry,
  renderDeploymentRegistryFile,
  resolveDropAssetUrl,
  resolveStripeCheckoutEnabledForDropFamily,
  resolveStripeProductTaxCodeForDropFamily,
  requireDropFamily,
  writeDeploymentRegistryFile,
  type DeploymentDropConfigSerialized,
  type DropFamily,
  type DeploymentDropRegistry,
  type MetadataPathFormat,
  type MintSelectionConfigSerialized,
} from './shared/deploymentRegistry.ts';
import {
  requireReceiptPoolSpec,
  type ReceiptPoolSpec,
} from './shared/receiptPoolConfig.ts';

import {
  assertStripeLivePriceConfigured,
  STRIPE_UNIT_AMOUNT_CENTS_MAX,
  STRIPE_UNIT_AMOUNT_CENTS_MIN,
} from '../shared/stripeCheckoutCore.ts';
import {
  BOX_MINTER_MAX_ITEMS_PER_BOX,
  BOX_MINTER_MIN_CONFIGURED_ITEMS_PER_BOX,
  BOX_MINTER_MINT_VARIANT_OPTION_COUNT,
} from '../shared/boxMinterProtocol.ts';
import {
  BUBBLEGUM_PROGRAM_ADDRESS,
  MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS,
  MPL_CORE_PROGRAM_ADDRESS,
  MPL_NOOP_PROGRAM_ADDRESS,
} from '../shared/solanaProgramAddresses.ts';
import {
  clusterApiUrl,
  Connection,
  Keypair,
  PublicKey,
  Transaction,
} from '@solana/web3.js';

const externalPrograms = {
  'MPL Core': MPL_CORE_PROGRAM_ADDRESS,
  'Metaplex Bubblegum': BUBBLEGUM_PROGRAM_ADDRESS,
  'Metaplex Account Compression': MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS,
  'Metaplex Noop': MPL_NOOP_PROGRAM_ADDRESS,
};

async function assertExecutableProgram(connection: Connection, programId: PublicKey, name: string) {
  const info = await retryRpcRead(`getAccountInfo(${name})`, () => connection.getAccountInfo(programId, 'confirmed'));
  if (!info?.executable) {
    const reason = info ? `not executable (owner ${info.owner})` : 'not deployed';
    throw new Error(`${name} program ${programId} is ${reason} on the selected cluster.`);
  }
}

function writeTempKeypairFile(kp: Keypair): string {
  const filePath = path.join(tmpdir(), `mons-shop-deployer-${crypto.randomUUID()}.json`);
  writeFileSync(filePath, JSON.stringify([...kp.secretKey]), { mode: 0o600, flag: 'wx' });
  return filePath;
}

function trimToUndefined(value: string | undefined): string | undefined {
  const trimmed = String(value || '').trim();
  return trimmed || undefined;
}

function describeExistingBoxMinterConfig(configData: Buffer): string {
  try {
    const cfg = decodeBoxMinterConfigForDeployPreflight(configData);
    return (
      `- existing admin   : ${cfg.admin.toBase58()}\n` +
      `- existing minted  : ${cfg.minted}/${cfg.maxSupply}\n` +
      `- existing uriBase : ${cfg.uriBase}`
    );
  } catch (err) {
    return (
      `- existing bytes   : ${configData.length}\n` +
      `- existing decode  : ${errorMessage(err)}`
    );
  }
}

function requireNonEmptyString(value: string | undefined, label: string): string {
  const trimmed = trimToUndefined(value);
  if (!trimmed) {
    throw new Error(`Missing ${label} in the drop recipe`);
  }
  return trimmed;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function prepareStripeCheckoutConfig(args: {
  solanaCluster: SolanaCluster;
  dropId: string;
  dropFamily: DropFamily;
  stripeCheckoutEnabled?: boolean;
  stripeLiveUnitAmountCents?: number;
}) {
  const stripeCheckout = resolveStripeCheckoutEnabledForDropFamily(args.stripeCheckoutEnabled, args.dropFamily);
  const stripeLiveUnitAmountCents = args.stripeLiveUnitAmountCents == null ? undefined : requireIntegerInRange({
    value: args.stripeLiveUnitAmountCents, label: 'stripeLiveUnitAmountCents',
    min: STRIPE_UNIT_AMOUNT_CENTS_MIN, max: STRIPE_UNIT_AMOUNT_CENTS_MAX,
  });

  assertStripeLivePriceConfigured({
    dropId: normalizeDropId(args.dropId),
    solanaCluster: args.solanaCluster,
    stripeCheckoutEnabled: stripeCheckout.enabled,
    stripeLiveUnitAmountCents,
  });

  return {
    ...(stripeCheckout.enabled ? { stripeCheckoutEnabled: true } : stripeCheckout.disabledOverride ? { stripeCheckoutEnabled: false } : {}),
    ...(stripeLiveUnitAmountCents != null ? { stripeLiveUnitAmountCents } : {}),
  };
}

function prepareSupply(drop: NewDropOnchainConfig, pool: ReceiptPoolSpec | null) {
  const config = pool?.receiptsTree ?? drop.receiptsTree;
  if (!config) throw new Error('Missing NEW_DROP.onchain.receiptsTree in the drop recipe.');
  const tree = {
    maxDepth: Number(config.maxDepth),
    maxBufferSize: Number(config.maxBufferSize),
    canopyDepth: Number(config.canopyDepth),
  };
  checkedReceiptTreeSpace(tree);
  const maxSupply = requireIntegerInRange({
    value: drop.maxSupply, label: 'NEW_DROP.onchain.maxSupply', min: 1, max: 0xffff_ffff,
  });
  const itemsPerBox = requireIntegerInRange({
    value: drop.itemsPerBox, label: 'NEW_DROP.onchain.itemsPerBox',
    min: BOX_MINTER_MIN_CONFIGURED_ITEMS_PER_BOX, max: BOX_MINTER_MAX_ITEMS_PER_BOX,
  });
  if (maxSupply * itemsPerBox > 0xffff) {
    throw new Error('Configured figure ID space exceeds the on-chain limit. Lower maxSupply or itemsPerBox.');
  }
  const leaves = maxSupply * (1 + itemsPerBox);
  if (leaves > 2 ** tree.maxDepth) {
    throw new Error(`Receipt tree needs ${leaves} leaves but holds ${2 ** tree.maxDepth}. Increase maxDepth.`);
  }
  return { tree, maxSupply, itemsPerBox };
}

function reservedReceiptLeaves(drop: { maxSupply: number; receiptMaxId?: number }) {
  return drop.receiptMaxId ?? drop.maxSupply;
}

export function assertReceiptPoolCapacity(args: {
  solanaCluster: SolanaCluster;
  receiptPoolId: string;
  metadataBase: string;
  maxSupply: number;
  receiptMaxId?: number;
  treeMaxDepth: number;
  existingDrops: Record<string, DeploymentDropConfigSerialized>;
  onchainNumMinted?: number;
}): { reservedLeaves: number; capacity: number } {
  const pool = `${args.solanaCluster}:${args.receiptPoolId}`;
  const base = normalizeDropBase(args.metadataBase);
  let existingReservation = 0;
  for (const drop of Object.values(args.existingDrops)) {
    if (drop.solanaCluster !== args.solanaCluster || drop.receiptPoolId !== args.receiptPoolId) continue;
    if (normalizeDropBase(drop.metadataBase) === base) {
      throw new Error(`Receipt pool ${pool} already has a drop using metadataBase ${args.metadataBase}`);
    }
    existingReservation += reservedReceiptLeaves(drop);
  }
  const maxSupply = requireIntegerInRange({
    value: args.maxSupply,
    label: 'receipt pool maxSupply',
    min: 1,
    max: 0xffff_ffff,
  });
  const reservedLeaves = existingReservation + requireIntegerInRange({
    value: reservedReceiptLeaves(args),
    label: 'receipt pool reservation',
    min: maxSupply,
    max: 0xffff_ffff,
  });
  const capacity = 2 ** args.treeMaxDepth;
  if (reservedLeaves > capacity) {
    throw new Error(
      `Receipt pool ${pool} capacity exceeded: ${reservedLeaves}/${capacity} reserved leaves`,
    );
  }
  if (args.onchainNumMinted != null && args.onchainNumMinted > existingReservation) {
    throw new Error(
      `Receipt pool ${pool} has ${args.onchainNumMinted} minted leaves but only ${existingReservation} registered leaves before this drop`,
    );
  }
  return { reservedLeaves, capacity };
}

function prepareMintSelectionConfig(drop: NewDropOnchainConfig): MintSelectionConfigSerialized | undefined {
  const selection = drop.mintSelection;
  if (!selection) return;
  if (selection.kind !== 'size' || drop.itemsPerBox !== 0) {
    throw new Error('Only size selection on direct-delivery drops is supported.');
  }
  if (!Array.isArray(selection.options) || selection.options.length !== BOX_MINTER_MINT_VARIANT_OPTION_COUNT) {
    throw new Error(`Expected ${BOX_MINTER_MINT_VARIANT_OPTION_COUNT} size options.`);
  }
  const keys = new Set<string>();
  let nextId = 1;
  const options = selection.options.map((option, index) => {
    const field = `NEW_DROP.onchain.mintSelection.options[${index}]`;
    const key = requireNonEmptyString(option.key, `${field}.key`);
    const label = requireNonEmptyString(option.label, `${field}.label`);
    if (keys.has(key)) throw new Error(`Duplicate size selection key: ${key}`);
    keys.add(key);
    const startId = requireIntegerInRange({ value: option.startId, label: `${field}.startId`, min: nextId, max: nextId });
    const endId = requireIntegerInRange({ value: option.endId, label: `${field}.endId`, min: startId, max: 0xffff_ffff });
    nextId = endId + 1;
    return { key, label, startId, endId };
  });
  if (nextId - 1 !== drop.maxSupply) throw new Error('Size selections must cover the entire drop supply.');
  return { kind: 'size', options };
}

type PreparedCollectionMetadata = {
  name: string;
  symbol: string;
  sellerFeeBasisPoints: number;
  description?: string;
  externalUrl?: string;
  image?: string;
  creators?: MplCoreRoyaltyCreator[];
};

function prepareCollectionMetadata(
  dropCfg: NewDropOnchainConfig,
  receiptPoolSpec?: ReceiptPoolSpec | null,
): PreparedCollectionMetadata {
  if (receiptPoolSpec) {
    return {
      name: receiptPoolSpec.collectionName,
      symbol: receiptPoolSpec.collectionSymbol,
      sellerFeeBasisPoints: receiptPoolSpec.royaltiesBasisPoints,
      description: receiptPoolSpec.collectionDescription,
      externalUrl: receiptPoolSpec.collectionExternalUrl,
      image: receiptPoolSpec.collectionImage,
    };
  }
  const metadata = dropCfg.collectionMetadata;
  const label = 'NEW_DROP.onchain.collectionMetadata';
  if (!metadata || typeof metadata !== 'object') {
    throw new Error(`Missing ${label} in the drop recipe`);
  }
  return {
    name: requireNonEmptyString(metadata.name, `${label}.name`),
    symbol: requireNonEmptyString(metadata.symbol, `${label}.symbol`),
    sellerFeeBasisPoints: requireIntegerInRange({
      value: metadata.sellerFeeBasisPoints,
      label: `${label}.sellerFeeBasisPoints`,
      min: 0,
      max: 10_000,
    }),
    description: trimToUndefined(metadata.description),
    externalUrl: trimToUndefined(metadata.externalUrl),
    image: trimToUndefined(metadata.image),
    creators: metadata.creators
      ? parseCollectionRoyaltyCreators({ properties: { creators: metadata.creators } })
      : undefined,
  };
}

function formatJsonValueForError(value: unknown): string {
  if (typeof value === 'undefined') return '(missing)';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function extractTrimmedStringField(value: unknown): string | undefined {
  return typeof value === 'string' ? trimToUndefined(value) : undefined;
}

function collectionRoyaltyCreatorsFingerprint(creators: readonly MplCoreRoyaltyCreator[]): string {
  return JSON.stringify(creators.map(({ address, percentage }) => [address.toBase58(), percentage]));
}

function collectionRoyaltyMismatch(
  expected: readonly MplCoreRoyaltyCreator[],
  actual: readonly MplCoreRoyaltyCreator[],
): string | undefined {
  const wanted = collectionRoyaltyCreatorsFingerprint(expected);
  const found = collectionRoyaltyCreatorsFingerprint(actual);
  if (wanted !== found) return `expected ${wanted}, got ${found}`;
}

export function assertCollectionRoyaltyCreatorsUnchanged(
  expected: readonly MplCoreRoyaltyCreator[],
  actual: readonly MplCoreRoyaltyCreator[],
): void {
  const mismatch = collectionRoyaltyMismatch(expected, actual);
  if (mismatch) {
    throw new Error(`collection.json properties.creators changed during deployment: ${mismatch}`);
  }
}

async function readMetadataJson(url: string, label: string, fetchImpl: typeof fetch = fetch) {
  const fetchUrl = resolveDropAssetUrl(url);
  const source = `- url: ${url}\n- fetch url: ${fetchUrl}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  let response: Response;
  try {
    response = await fetchImpl(fetchUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
  } catch (error) {
    throw new Error(`Failed to fetch ${label} JSON for preflight validation.\n${source}\n- error: ${errorMessage(error)}`, { cause: error });
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    throw new Error(`${label} returned ${response.status} ${response.statusText}.\n${source}`);
  }

  let value: unknown;
  try {
    value = await response.json();
  } catch (error) {
    throw new Error(`Invalid JSON at ${label} URL.\n${source}\n- error: ${errorMessage(error)}`, { cause: error });
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid ${label} payload at ${url} (expected a JSON object at top-level).`);
  }
  return { json: value as Record<string, unknown>, source };
}

async function assertCollectionMetadataJsonMatchesNewDrop(args: {
  metadataBase: string;
  collectionMetadataUri?: string;
  expectedCreator?: string;
  expected: PreparedCollectionMetadata;
}): Promise<{ creators: MplCoreRoyaltyCreator[] }> {
  const { expected, expectedCreator } = args;
  const url = trimToUndefined(args.collectionMetadataUri) || `${args.metadataBase}/collection.json`;
  const { json, source } = await readMetadataJson(url, 'collection metadata');
  const failure = `collection.json preflight validation failed.\n${source}`;
  let creators: MplCoreRoyaltyCreator[];
  try {
    creators = parseCollectionRoyaltyCreators(json);
  } catch (error) {
    throw new Error(`${failure}\n- ${errorMessage(error)}`, { cause: error });
  }

  const mismatches: string[] = [];
  const fields = {
    name: expected.name,
    symbol: expected.symbol,
    seller_fee_basis_points: expected.sellerFeeBasisPoints,
    description: expected.description,
    external_url: expected.externalUrl,
    image: expected.image,
  };
  for (const [field, wanted] of Object.entries(fields)) {
    if (wanted === undefined) continue;
    const value = json[field];
    const actual = typeof wanted === 'string' ? extractTrimmedStringField(value) : value;
    if (actual !== wanted) {
      mismatches.push(`${field}: expected ${JSON.stringify(wanted)}, got ${formatJsonValueForError(value)}`);
    }
  }
  if (expectedCreator && (
    creators.length !== 1 ||
    creators[0].address.toBase58() !== expectedCreator ||
    creators[0].percentage !== 100
  )) {
    mismatches.push(`properties.creators: expected ${expectedCreator} (100%)`);
  }
  if (expected.creators) {
    const mismatch = collectionRoyaltyMismatch(expected.creators, creators);
    if (mismatch) mismatches.push(`properties.creators: ${mismatch}`);
  }
  if (mismatches.length) {
    throw new Error(
      `${failure}\n- ${mismatches.join('\n- ')}\n` +
      `Check the recipe and collection.json before deploying.`,
    );
  }
  return { creators };
}

export async function assertReceiptMetadataRange(args: {
  metadataBase: string;
  maxSupply: number;
  treeCapacity: number;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  const treeCapacity = requireIntegerInRange({
    value: args.treeCapacity,
    label: 'receipt metadata treeCapacity',
    min: 1,
    max: Number.MAX_SAFE_INTEGER,
  });
  const maxSupply = requireIntegerInRange({
    value: args.maxSupply,
    label: 'receipt metadata maxSupply',
    min: 1,
    max: treeCapacity,
  });
  let nextId = 1;
  let failure: { error: unknown } | undefined;
  async function validateNext() {
    try {
      while (!failure && nextId <= maxSupply) {
        const id = nextId++;
        const url = `${args.metadataBase}/rb${id}.json`;
        const label = `Receipt metadata ${id}`;
        const { json } = await readMetadataJson(url, label, args.fetchImpl);
        if (json.id !== id || !extractTrimmedStringField(json.name) || !extractTrimmedStringField(json.image)) {
          throw new Error(`${label} is missing sequential id, name, or image: ${url}`);
        }
      }
    } catch (error) {
      failure ??= { error };
    }
  }
  await Promise.all(Array.from({ length: Math.min(16, maxSupply) }, validateNext));
  if (failure) throw failure.error;
}

type RegistrySnapshot = { exists: true; content: string };

export async function commitDeploymentRegistry(args: {
  registryPath: string;
  expectedSnapshot: RegistrySnapshot;
  expectedWrittenSnapshot: RegistrySnapshot;
}, io: {
  snapshot?: (file: string) => RegistrySnapshot | { exists: false };
  write?: typeof writeDeploymentRegistryFile;
} = {}): Promise<string> {
  const { registryPath, expectedSnapshot, expectedWrittenSnapshot } = args;
  const snapshot = io.snapshot ?? ((file: string) => ({ exists: true, content: readFileSync(file, 'utf8') }));
  if (!isDeepStrictEqual(snapshot(registryPath), expectedSnapshot)) {
    throw new Error(`Canonical deployment registry changed after it was prepared: ${registryPath}`);
  }
  (io.write ?? writeDeploymentRegistryFile)({
    filePath: registryPath, expectedContent: expectedSnapshot.content, nextContent: expectedWrittenSnapshot.content,
  });
  try {
    if (!isDeepStrictEqual(snapshot(registryPath), expectedWrittenSnapshot)) {
      throw new Error(`Canonical deployment registry write did not produce the prepared content: ${registryPath}`);
    }
  } catch (cause) {
    throw new DeploymentRegistryPostCommitVerificationError(registryPath, cause);
  }
  return registryPath;
}

async function registryForNewDrop(registryPath: string, dropId: string) {
  const registry = await readDeploymentDropRegistry(registryPath);
  if (Object.hasOwn(registry.drops, dropId)) throw new Error(`Drop ${dropId} already exists in ${registryPath}.`);
  if (Object.hasOwn(registry.tombstones, dropId)) throw new Error(`Drop ${dropId} has a tombstoned BoxMinter config in ${registryPath}.`);
  // Check writability and the exact snapshot before funding, without rewriting the file.
  writeDeploymentRegistryFile({
    filePath: registryPath, expectedContent: registry.sourceContent, nextContent: registry.sourceContent,
  });
  return registry;
}

export function prepareDeploymentRegistry(registry: DeploymentDropRegistry, drop: DeploymentDropConfigSerialized) {
  const { dropId } = drop;
  if (Object.hasOwn(registry.drops, dropId) || Object.hasOwn(registry.tombstones, dropId)) {
    throw new Error(`Deployment registry already contains ${dropId}. Choose a new drop ID.`);
  }
  const drops = { ...registry.drops, [dropId]: drop };
  validateDeploymentDiscountRoots(drops);
  const prices = validateBoxMinterInitInputs(drop);
  const content = renderDeploymentRegistryFile({ ...registry, drops });
  return { ...prices, content };
}

function assertReceiptPoolUnchanged(
  before: DeploymentDropRegistry,
  current: DeploymentDropRegistry,
  drop: DeploymentDropConfigSerialized,
) {
  if (!drop.receiptPoolId) return;
  const key = `${drop.solanaCluster}:${drop.receiptPoolId}`;
  const reservations = (registry: DeploymentDropRegistry) => new Map(Object.values(registry.drops)
    .filter(row => row.solanaCluster === drop.solanaCluster && row.receiptPoolId === drop.receiptPoolId)
    .map(row => [row.dropId, [row.maxSupply, reservedReceiptLeaves(row)]]));
  if (!isDeepStrictEqual(before.receiptPools[key], current.receiptPools[key]) ||
      !isDeepStrictEqual(reservations(before), reservations(current))) {
    throw new Error(`Receipt pool ${key} or its reservations changed during deployment.`);
  }
}

export async function commitFundedDeployment(args: {
  root: string;
  lockedRegistry: DeploymentDropRegistry;
  drop: DeploymentDropConfigSerialized;
  lookupTable: PublicKey;
  reuse: { referenceDropId?: string } | null;
  readPoolMinted?: () => Promise<number>;
}) {
  const { root, lockedRegistry, lookupTable, reuse } = args;
  const registryPath = path.join(root, DEPLOYMENT_MANIFEST_PATH);
  const drop = { ...args.drop, deliveryLookupTable: lookupTable.toBase58() };
  const onchainNumMinted = drop.receiptPoolId ? await args.readPoolMinted?.() : undefined;
  const current = await readDeploymentDropRegistry(registryPath);
  const { content: nextContent } = prepareDeploymentRegistry(current, drop);
  if (current.sourceContent !== lockedRegistry.sourceContent) {
    assertReceiptPoolUnchanged(lockedRegistry, current, drop);
    const selection = {
      registry: current,
      solanaCluster: drop.solanaCluster,
      dropId: drop.dropId,
      desiredMetadataPathFormat: drop.metadataPathFormat,
    };
    if (reuse) {
      resolveReusableProgramId({
        ...selection, referenceDropId: reuse.referenceDropId, journalProgramId: drop.boxMinterProgramId,
      });
    }
    assertProgramReuseMatchesMetadataPathFormat({ ...selection, programId: drop.boxMinterProgramId });
  }
  if (drop.receiptPoolId) {
    if (onchainNumMinted === undefined || !Number.isSafeInteger(onchainNumMinted) || onchainNumMinted < 0) {
      throw new Error('A current minted leaf count is required to register a pooled drop.');
    }
    const pool = current.receiptPools[`${drop.solanaCluster}:${drop.receiptPoolId}`];
    assertReceiptPoolCapacity({
      solanaCluster: drop.solanaCluster,
      receiptPoolId: drop.receiptPoolId,
      metadataBase: drop.metadataBase,
      maxSupply: drop.maxSupply,
      receiptMaxId: drop.receiptMaxId,
      treeMaxDepth: pool.receiptsTreeMaxDepth,
      existingDrops: current.drops,
      onchainNumMinted,
    });
  }
  return commitDeploymentRegistry({
    registryPath,
    expectedSnapshot: { exists: true, content: current.sourceContent },
    expectedWrittenSnapshot: { exists: true, content: nextContent },
  });
}

async function assertReusableProgram(connection: Connection, programId: PublicKey) {
  await assertExecutableProgram(connection, programId, 'box_minter');
  const legacyPda = boxMinterConfigPda(programId);
  const info = await retryRpcRead(`getAccountInfo(legacy singleton ${legacyPda})`, () =>
    connection.getAccountInfo(legacyPda, 'confirmed'));
  if (info?.data?.length) {
    throw new Error(`Cannot reuse program ${programId}. Legacy singleton config ${legacyPda} already exists.\n` +
      `${describeExistingBoxMinterConfig(info.data)}\nSet NEW_DROP.deploy.reuseProgramId=false for a fresh program.`);
  }
}

function assertProgramReuseMatchesMetadataPathFormat(args: {
  registry: DeploymentDropRegistry;
  solanaCluster: SolanaCluster;
  dropId: string;
  programId: string;
  desiredMetadataPathFormat: MetadataPathFormat;
}) {
  const mismatches = Object.values(args.registry.drops).filter(drop =>
    drop.dropId !== args.dropId && drop.solanaCluster === args.solanaCluster &&
    drop.boxMinterProgramId === args.programId && drop.metadataPathFormat !== args.desiredMetadataPathFormat);
  if (!mismatches.length) return;
  throw new Error(
    `Cannot reuse program id ${args.programId} for ${args.dropId} on ${args.solanaCluster}.\n` +
      `This deploy would write the ${args.desiredMetadataPathFormat} metadata layout, but the registry already maps that program id to a different layout:\n` +
      mismatches.map(drop => `- ${drop.dropId}: ${drop.metadataPathFormat} (${DEPLOYMENT_MANIFEST_PATH})`).join('\n'),
  );
}

async function assertSplitPaymentsV1Capability(args: {
  connection: Connection;
  programId: PublicKey;
  feePayer: PublicKey;
}): Promise<void> {
  const tx = new Transaction().add(
    buildSplitPaymentsV1CapabilityIx(args.programId),
  );
  tx.feePayer = args.feePayer;
  tx.recentBlockhash = (
    await retryRpcRead('getLatestBlockhash(split payments v1 capability)', () =>
      args.connection.getLatestBlockhash('confirmed'),
    )
  ).blockhash;
  const simulated = await args.connection.simulateTransaction(tx);
  if (simulated.value.err) {
    throw new Error(
      `Program ${args.programId.toBase58()} does not support split-payments-v1.\n` +
        `Upgrade the shared program with upgrade-onchain before deploying this drop.\n` +
        `Simulation error: ${JSON.stringify(simulated.value.err)}\n` +
        `Logs:\n${(simulated.value.logs || []).join('\n')}`,
    );
  }
  console.log('✅ split-payments-v1 program capability verified');
}

function readSolanaActiveReleaseBinDir(): string | undefined {
  const home = process.env.HOME;
  if (!home) return undefined;
  const configPath = path.join(home, '.config', 'solana', 'install', 'config.yml');
  if (existsSync(configPath)) {
    const cfg = readFileSync(configPath, 'utf8');
    const match = cfg.match(/^\s*active_release_dir:\s*(.+)\s*$/m);
    if (match?.[1]) {
      return path.join(match[1].trim(), 'bin');
    }
  }
  // Default install location for both legacy solana-install and agave-install.
  return path.join(home, '.local', 'share', 'solana', 'install', 'active_release', 'bin');
}

function run(cmd: string, args: string[], opts: { cwd?: string; env?: Record<string, string | undefined> } = {}) {
  const env = opts.env ? { ...process.env, ...opts.env } : process.env;
  const res = spawnSync(cmd, args, { stdio: 'inherit', cwd: opts.cwd, env });
  if (res.status !== 0) {
    throw new Error(`Command failed: ${cmd} ${args.join(' ')}`);
  }
}

type ReusableProgramResolution = {
  programId: string;
  source: string;
};

type ReusableProgramSelection = {
  solanaCluster: SolanaCluster;
  dropId: string;
  desiredMetadataPathFormat: MetadataPathFormat;
  referenceDropId?: string;
  journalProgramId?: string;
};

function resolveReusableProgramId(args: ReusableProgramSelection & {
  registry: DeploymentDropRegistry;
}): ReusableProgramResolution {
  const dropId = normalizeAndValidateDropId(args.dropId);
  const { journalProgramId } = args;
  const rawReferenceDropId = trimToUndefined(args.referenceDropId);
  if (rawReferenceDropId) {
    const referenceDropId = normalizeAndValidateDropId(rawReferenceDropId, 'NEW_DROP.deploy.reuseProgramIdFromDropId');
    const reference = args.registry.drops[referenceDropId];
    if (!reference || reference.solanaCluster !== args.solanaCluster) {
      throw new Error(
        `NEW_DROP.deploy.reuseProgramIdFromDropId=${referenceDropId} did not match any ${args.solanaCluster} deployment registry entry.\n` +
          `Check the source drop ID or deploy the referenced drop first.`,
      );
    }
    if (journalProgramId !== undefined && reference.boxMinterProgramId !== journalProgramId) {
      throw new Error(
        `Reusable program changed for ${referenceDropId}. Expected ${journalProgramId} from the deployment journal, found ${reference.boxMinterProgramId}.`,
      );
    }
    new PublicKey(reference.boxMinterProgramId);
    return { programId: reference.boxMinterProgramId, source: `${referenceDropId} (${DEPLOYMENT_MANIFEST_PATH})` };
  }

  const candidates = Object.values(args.registry.drops).filter(drop =>
    drop.dropId !== dropId && drop.solanaCluster === args.solanaCluster &&
    drop.metadataPathFormat === args.desiredMetadataPathFormat);
  const programIds = [...new Set(candidates.map(drop => drop.boxMinterProgramId))];
  if (journalProgramId !== undefined) {
    if (!programIds.includes(journalProgramId)) {
      throw new Error(
        `Program ${journalProgramId} from the deployment journal no longer matches any ${args.desiredMetadataPathFormat} drop on ${args.solanaCluster}.`,
      );
    }
    return { programId: journalProgramId, source: 'deployment journal' };
  }
  if (programIds.length === 1) {
    new PublicKey(programIds[0]);
    return {
      programId: programIds[0],
      source: `existing ${args.desiredMetadataPathFormat} ${args.solanaCluster} drops`,
    };
  }
  if (!programIds.length) {
    throw new Error(
      `NEW_DROP.deploy.reuseProgramId=true, but no existing ${args.desiredMetadataPathFormat} drop was found on ${args.solanaCluster}.\n` +
        `Set NEW_DROP.deploy.reuseProgramId=false for the first shared-program drop, or set NEW_DROP.deploy.reuseProgramIdFromDropId.`,
    );
  }
  throw new Error(
    `NEW_DROP.deploy.reuseProgramId=true is ambiguous on ${args.solanaCluster}; found multiple reusable program ids: ${programIds.join(', ')}.\n` +
      `Set NEW_DROP.deploy.reuseProgramIdFromDropId in the drop recipe.`,
  );
}

export async function revalidateReusableProgramResolution(args: ReusableProgramSelection & {
  root: string;
  expected: ReusableProgramResolution;
  registry?: DeploymentDropRegistry;
}): Promise<ReusableProgramResolution> {
  const registry = args.registry ?? await readDeploymentDropRegistry(path.join(args.root, DEPLOYMENT_MANIFEST_PATH));
  const current = resolveReusableProgramId({ ...args, registry });
  const expectedProgramId = new PublicKey(args.expected.programId);
  const currentProgramId = new PublicKey(current.programId);
  if (!currentProgramId.equals(expectedProgramId)) {
    throw new Error(
      `Reusable program selection changed while waiting for deployer credentials.\n` +
        `- before prompt: ${expectedProgramId.toBase58()} (${args.expected.source})\n` +
        `- under lock   : ${currentProgramId.toBase58()} (${current.source})\n` +
        `No deployment mutation was started. Rerun to review and validate the current program lineage.`,
    );
  }
  assertProgramReuseMatchesMetadataPathFormat({
    registry,
    solanaCluster: args.solanaCluster,
    dropId: args.dropId,
    programId: current.programId,
    desiredMetadataPathFormat: args.desiredMetadataPathFormat,
  });
  return current;
}

export function formatFreshProgramKeypairNotice(args: {
  programId: string;
  programKeypairPath: string;
  backupPath?: string;
}): string {
  const lines = [
    '',
    '================================================================================',
    'IMPORTANT: FRESH SHARED PROGRAM KEYPAIR CREATED',
    '================================================================================',
    `Program id:   ${args.programId}`,
    `Keypair path: ${path.resolve(args.programKeypairPath)}`,
    '',
    'Back up this keypair file immediately. It is not tracked by git.',
    'You need it to resume an unfinished upload to this program ID.',
  ];

  if (args.backupPath) {
    lines.push('', `Previous keypair backup: ${path.resolve(args.backupPath)}`);
  }

  lines.push('================================================================================', '');
  return lines.join('\n');
}

export async function runStandardDropDeployment(extraArgs: string[], options: {
  root?: string;
  createConnection?: (url: string) => Connection;
  promptPrivateKey?: () => Promise<string>;
  initializer?: PublicKey;
} = {}) {
  const retryProgram = extraArgs[1] === '--retry-program' ? extraArgs[2] : undefined;
  if (extraArgs.length !== 1 && !(extraArgs.length === 3 && retryProgram)) {
    throw new Error(`Expected a dropId and optional --retry-program <programId>.\n${newDropConfigUsage()}`);
  }
  if (!String(extraArgs[0] || '').trim()) {
    throw new Error(`Missing dropId.\n${newDropConfigUsage()}`);
  }
  const root = options.root ?? fileURLToPath(new URL('../', import.meta.url));
  const onchainDir = path.join(root, 'onchain');
  const deploymentRegistryPath = path.join(root, DEPLOYMENT_MANIFEST_PATH);
  const dropId = normalizeAndValidateDropId(extraArgs[0], 'requested dropId');
  const { config: newDropConfig, configPath } = await loadNewDropConfigById({ root, dropId });
  const { deploy: deployCfg, onchain: dropCfg } = newDropConfig;
  if (dropCfg.operationsConfig) {
    throw new Error(`Two-config drops use the existing program only. Run npm run deploy-two-config-drop -- ${dropId} --manifest <inventory.json> to inspect, then add --write after review.`);
  }
  const checkInputs = deploymentInputCheck(root, configPath, newDropConfig);
  const metadataPathFormat = 'compact' as const;
  const cluster = deployCfg.solanaCluster;
  const dropFamily = requireDropFamily(dropCfg.dropFamily, 'NEW_DROP.onchain.dropFamily');
  const stripeCheckoutConfig = prepareStripeCheckoutConfig({
    solanaCluster: cluster,
    dropId,
    dropFamily,
    stripeCheckoutEnabled: dropCfg.stripeCheckoutEnabled,
    stripeLiveUnitAmountCents: dropCfg.stripeLiveUnitAmountCents,
  });
  const salesMode = normalizeDropSalesMode(dropCfg.salesMode);
  const receiptPoolId = trimToUndefined(dropCfg.receiptPoolId);
  if ((salesMode === 'stripe_receipt_only') !== Boolean(receiptPoolId)) {
    throw new Error('NEW_DROP.onchain.receiptPoolId must be paired with salesMode=stripe_receipt_only');
  }
  const receiptPoolSpec = receiptPoolId ? requireReceiptPoolSpec(receiptPoolId) : null;
  const dropMetadataBase = normalizeDropBase(requireNonEmptyString(dropCfg.metadataBase, 'NEW_DROP.onchain.metadataBase'));
  const { discountMerkle } = prepareInitDropInputs({ root, configPath, dropCfg, dropMetadataBase });
  const discountRoot = discountMerkle.root.toString('hex');
  const dropSeed = createHash('sha256').update(dropId).digest();
  const recovery = openDropJournal(root, dropId);
  if (retryProgram && (recovery.plan?.programId !== retryProgram || recovery.plan.reuseProgram)) {
    throw new Error('Retry requires the original fresh program ID from the deployment journal.');
  }
  if (recovery.plan && (recovery.plan.cluster !== cluster || recovery.plan.reuseProgram !== deployCfg.reuseProgramId)) {
    throw new Error('Deployment network or program selection changed. Preserve the deployment journal.');
  }
  if (recovery.registration && !recovery.registration.complete) {
    const release = acquireDeploymentRegistryMutationLock({ root, operation: `verify deployment ${dropId}` });
    try {
      const registry = await readDeploymentDropRegistry(deploymentRegistryPath);
      const registered = registry.drops[dropId];
      if (registered) {
        recovery.complete(registered, () => {
          validateDeploymentDiscountRoots(registry.drops);
          if (dropFamily !== registered.dropFamily || discountRoot !== registered.discountMerkleRoot) {
            throw new Error('Discount family or Merkle root differs from the registered drop. Restore the original recipe and whitelist.');
          }
          const dataset = requireDiscountMerkleDatasetIdentity({
            dropFamily: registered.dropFamily, rootHex: registered.discountMerkleRoot,
          });
          checkInputs();
          writeDiscountMerkleJson({ ...discountMerkle, filePath: path.join(root, dataset.relativePath) });
        });
        console.log(`Recovered registration for ${dropId}. No transactions sent.`);
        return;
      }
    } finally { release(); }
  }
  const preflightRegistry = await registryForNewDrop(deploymentRegistryPath, dropId);
  const collectionMetadata = prepareCollectionMetadata(dropCfg, receiptPoolSpec);
  const effectiveDropSymbol = receiptPoolSpec?.collectionSymbol ?? requireNonEmptyString(dropCfg.symbol, 'NEW_DROP.onchain.symbol');
  const { tree: receiptsTreeConfig, maxSupply, itemsPerBox } = prepareSupply(dropCfg, receiptPoolSpec);
  const coreCollectionRoyaltiesBps = Number(receiptPoolSpec?.royaltiesBasisPoints ?? dropCfg.coreCollectionRoyaltiesBps);
  if (collectionMetadata.sellerFeeBasisPoints !== coreCollectionRoyaltiesBps) {
    throw new Error(`Collection royalties in ${configPath} differ from sellerFeeBasisPoints (${collectionMetadata.sellerFeeBasisPoints}).`);
  }
  const poolKey = receiptPoolSpec && `${cluster}:${receiptPoolSpec.receiptPoolId}`;
  const receiptPoolDeployment = poolKey ? preflightRegistry.receiptPools[poolKey] : undefined;
  const checkPool = (registry: DeploymentDropRegistry, onchainNumMinted?: number) => {
    if (!receiptPoolSpec) return;
    assertReceiptPoolCapacity({
      solanaCluster: cluster, receiptPoolId: receiptPoolSpec.receiptPoolId, metadataBase: dropMetadataBase,
      maxSupply, treeMaxDepth: receiptsTreeConfig.maxDepth, existingDrops: registry.drops, onchainNumMinted,
    });
  };
  if (receiptPoolSpec) {
    if (!receiptPoolDeployment) {
      throw new Error(`Receipt pool ${poolKey} is not deployed. Run npm run deploy-receipt-pool -- ${receiptPoolId} ${cluster}.`);
    }
    if (deployCfg.coreCollectionPubkey || dropCfg.collectionMetadata || dropCfg.receiptsTree || dropCfg.coreCollectionRoyaltiesBps != null) {
      throw new Error('Pooled drops must use the collection, royalties and tree dimensions from the pool spec.');
    }
    if (!stripeCheckoutConfig.stripeCheckoutEnabled || dropCfg.itemsPerBox !== 0 || dropCfg.maxPerTx !== 1 ||
        dropCfg.mintSelection || dropCfg.priceSol !== 1_000_000 || dropCfg.discountPriceSol !== 1_000_000) {
      throw new Error('stripe_receipt_only requires Stripe enabled, itemsPerBox=0, maxPerTx=1, no mintSelection, and sentinel SOL prices of 1_000_000');
    }
    assertReceiptPoolDeploymentMatchesSpec({ deployment: receiptPoolDeployment, spec: receiptPoolSpec, solanaCluster: cluster });
    checkPool(preflightRegistry);
  }
  const rpcUrlForApps = deployCfg.solanaRpcUrl || clusterApiUrl(cluster);
  const solanaBinDir = deployCfg.reuseProgramId ? undefined : readSolanaActiveReleaseBinDir();

  const readCollection = () => assertCollectionMetadataJsonMatchesNewDrop({
    metadataBase: dropMetadataBase,
    collectionMetadataUri: receiptPoolSpec?.collectionMetadataUri,
    expectedCreator: receiptPoolSpec?.royaltiesRecipient,
    expected: collectionMetadata,
  });
  console.log(`Deploying ${dropId} on ${cluster} from ${path.relative(root, configPath)}`);
  console.log('Receipt tree:', receiptsTreeConfig);
  console.log('Collection metadata:', receiptPoolSpec?.collectionMetadataUri ?? `${dropMetadataBase}/collection.json`);
  if (deployCfg.coreCollectionPubkey) console.log('Existing collection:', deployCfg.coreCollectionPubkey);
  const { creators } = await readCollection();
  if (receiptPoolSpec) {
    await assertReceiptMetadataRange({ metadataBase: dropMetadataBase, maxSupply, treeCapacity: 2 ** receiptsTreeConfig.maxDepth });
  }

  const connection = options.createConnection?.(rpcUrlForApps) ?? new Connection(rpcUrlForApps, { commitment: 'confirmed' });
  const genesis = await retryRpcRead('getGenesisHash', () => connection.getGenesisHash());
  if (recovery.plan && recovery.plan.genesis !== genesis) throw new Error('RPC network differs from the deployment journal.');
  for (const [name, address] of Object.entries(externalPrograms)) {
    await assertExecutableProgram(connection, new PublicKey(address), name);
  }
  if (receiptPoolSpec && receiptPoolDeployment) {
    const { numMinted } = await validateReceiptPoolDeployment({
      connection, deployment: receiptPoolDeployment, spec: receiptPoolSpec, solanaCluster: cluster, commitment: 'finalized',
    });
    checkPool(preflightRegistry, numMinted);
  }

  const reuseProgramId = deployCfg.reuseProgramId;
  const programSelection: ReusableProgramSelection = {
    solanaCluster: cluster,
    dropId,
    desiredMetadataPathFormat: metadataPathFormat,
    referenceDropId: deployCfg.reuseProgramIdFromDropId,
    journalProgramId: recovery.plan?.programId,
  };
  const reusableProgram = reuseProgramId
    ? resolveReusableProgramId({ ...programSelection, registry: preflightRegistry })
    : null;
  const pinnedProgram = reusableProgram?.programId ?? recovery.plan?.programId;
  const freshProgramKeypair = pinnedProgram ? undefined : Keypair.generate();
  const programPk = freshProgramKeypair?.publicKey ?? new PublicKey(pinnedProgram!);
  const programId = programPk.toBase58();
  if (reusableProgram) {
    await assertReusableProgram(connection, programPk);
    assertProgramReuseMatchesMetadataPathFormat({ ...programSelection, registry: preflightRegistry, programId });
    console.log(`Reusing program ${programId} from ${reusableProgram.source}`);
  }
  const configPda = boxMinterConfigPda(programPk, dropSeed);
  const preflightCfgInfo = await retryRpcRead(`getAccountInfo(preflight config ${configPda.toBase58()})`, () =>
    connection.getAccountInfo(configPda, { commitment: 'finalized' }),
  );
  let existingCollection: PublicKey | undefined;
  if (preflightCfgInfo) {
    if (preflightCfgInfo.executable || !preflightCfgInfo.owner.equals(programPk)) throw new Error('Unexpected config PDA owner.');
    const decoded = decodeBoxMinterConfigForDeployPreflight(preflightCfgInfo.data);
    existingCollection = decoded.coreCollection;
    if (decoded.started || decoded.minted !== 0) {
      throw new Error(`Drop ${dropId} has already started at ${configPda} (${decoded.minted} minted). Choose a new drop ID.`);
    }
    console.log(`Resumable unstarted config found: ${configPda}`);
  }
  const validateDiscounts = () => validateDiscountMerkleDatasetForDeploy({
    root, configPath, dropId, dropFamily, merkleRoot: discountMerkle.root, proofs: discountMerkle.proofs,
  });
  await validateDiscounts();

  console.log('Enter the deployer wallet private key (input is hidden).');
  console.log('Accepted formats: base58 secret key, or JSON array (like ~/.config/solana/id.json contents).');
  const payer = parsePrivateKeyInput(await (options.promptPrivateKey?.() ?? promptMaskedInput('deployer private key: ')));
  console.log('deployer pubkey:', payer.publicKey.toBase58());
  const initializer = options.initializer ?? new PublicKey(BOX_MINTER_INITIALIZER);
  if (!payer.publicKey.equals(initializer)) throw new Error(`Box minter requires initializer ${initializer.toBase58()}.`);
  if (
    receiptPoolSpec &&
    !payer.publicKey.equals(new PublicKey(receiptPoolSpec.authority))
  ) {
    throw new Error(
      `Receipt pool drops must use admin ${receiptPoolSpec.authority}`,
    );
  }

  const releaseDeploymentRegistryLock = acquireDeploymentRegistryMutationLock({
    root,
    operation: `deploy ${dropId}`,
  });
  let buildWorkspace: ReturnType<typeof createSolanaBuildWorkspace> | undefined;
  const deploymentCleanup = registerDeploymentCleanup({
    releaseDeploymentRegistryLock,
    cleanupResources: () => buildWorkspace?.cleanup(),
  });
  try {
    const lockedRegistry = await registryForNewDrop(deploymentRegistryPath, dropId);
    checkInputs();
    if (poolKey && !isDeepStrictEqual(lockedRegistry.receiptPools[poolKey], receiptPoolDeployment)) {
      throw new Error(`Receipt pool ${poolKey} changed while awaiting credentials.`);
    }
    if (reusableProgram) {
      await revalidateReusableProgramResolution({
        ...programSelection,
        root,
        registry: lockedRegistry,
        expected: reusableProgram,
      });
    }
    const discountMerkleDataset = await validateDiscounts();
    const existingCollectionId = receiptPoolDeployment?.collectionMint ?? deployCfg.coreCollectionPubkey ??
      (recovery.plan ? recovery.plan.existingCollection : existingCollection?.toBase58() ?? null);
    const pooledTree = receiptPoolDeployment?.receiptsMerkleTree ?? null;
    const journal = recovery.start({
      dropId, cluster, genesis, authority: payer.publicKey.toBase58(), programId, reuseProgram: reuseProgramId,
      recipeSha256: deploymentDigest({ ...newDropConfig, deploy: { ...deployCfg, solanaRpcUrl: undefined },
        creators: collectionRoyaltyCreatorsFingerprint(creators),
        discountRoot, receiptPoolDeployment, receiptsTreeConfig }),
      existingCollection: existingCollectionId, pooledTree,
    }, connection, payer, checkInputs);
    console.log(`Deployment journal: ${recovery.filePath}`);
    const resources = await planDropResources(journal, existingCollectionId, receiptPoolDeployment && {
      deployment: receiptPoolDeployment, checkCapacity: minted => checkPool(lockedRegistry, minted),
    }, {
      royaltiesBps: coreCollectionRoyaltiesBps, royaltiesCreators: creators,
    });
    const resolvedCoreCollection = resources.collection.address;
    const receiptsTree = resources.tree.address;
    if (existingCollection && !existingCollection.equals(resolvedCoreCollection)) {
      throw new Error('Existing config collection differs from the deployment journal.');
    }
    const treasury = new PublicKey(dropCfg.paymentRouting?.deliveryPaymentReceiver || dropCfg.treasury || payer.publicKey);
    const mintSelection = prepareMintSelectionConfig(dropCfg);
    const displayName = trimToUndefined(dropCfg.displayName);
    const stripeProductTaxCode = resolveStripeProductTaxCodeForDropFamily(
      dropCfg.stripeProductTaxCode, dropFamily, stripeCheckoutConfig.stripeCheckoutEnabled === true,
    );
    const mint = {
      metadataBase: dropMetadataBase,
      symbol: effectiveDropSymbol,
      namePrefix: dropCfg.namePrefix,
      figureNamePrefix: dropCfg.figureNamePrefix,
      discountMintsPerWallet: requireDiscountMintsPerWallet(dropCfg.discountMintsPerWallet, 'NEW_DROP.onchain.discountMintsPerWallet'),
      maxSupply,
      itemsPerBox,
      maxPerTx: Number(dropCfg.maxPerTx),
      ...(mintSelection ? { mintSelection } : {}),
    };
    const boxMinterConfig: DeploymentDropConfigSerialized = {
      ...mint,
      solanaCluster: cluster,
      dropId,
      dropFamily,
      collectionName: collectionMetadata.name,
      ...(displayName ? { displayName } : {}),
      ...(salesMode !== 'standard' ? { salesMode } : {}),
      ...(receiptPoolId ? { receiptPoolId } : {}),
      metadataPathFormat,
      ...(dropCfg.paymentRouting ? { paymentRouting: dropCfg.paymentRouting } : { treasury: treasury.toBase58() }),
      priceSol: Number(dropCfg.priceSol),
      discountPriceSol: Number(dropCfg.discountPriceSol),
      ...stripeCheckoutConfig,
      ...(stripeProductTaxCode ? { stripeProductTaxCode } : {}),
      discountMerkleRoot: discountRoot,
      boxMinterProgramId: programId,
      boxMinterConfigPda: configPda.toBase58(),
      collectionMint: resolvedCoreCollection.toBase58(),
      receiptsMerkleTree: receiptsTree.toBase58(),
      receiptsTreeMaxDepth: receiptsTreeConfig.maxDepth,
      receiptsTreeCanopyDepth: receiptsTreeConfig.canopyDepth,
      deliveryLookupTable: '',
    };
    const { priceLamports, discountPriceLamports } = prepareDeploymentRegistry(lockedRegistry, boxMinterConfig);
    const mintProceeds = boxMinterConfig.paymentRouting?.mintProceeds.map(recipient => ({
      address: new PublicKey(recipient.address),
      percentage: recipient.percentage,
    }));

    const collectionPlan = {
      journal, resources, configPda, payer: payer.publicKey,
      collectionMetadata: { name: collectionMetadata.name, uri: `${dropMetadataBase}/collection.json` },
    };
    const prepareProgramKeypair = () => {
      journal.assertCurrent();
      checkInputs();
      const programKeypairPath = prepareFreshProgramKeypair(root, programPk, freshProgramKeypair);
      if (freshProgramKeypair) console.log(formatFreshProgramKeypairNotice({ programId, programKeypairPath }));
      return programKeypairPath;
    };
    const checkCollection = async () => {
      const { delegated } = await preflightDropCollection(collectionPlan);
      if (delegated) return;
      if (freshProgramKeypair) {
        prepareProgramKeypair();
        journal.reserveProgramIdentity();
      }
      throw new Error(`Grant collection ${resolvedCoreCollection.toBase58()} the required UpdateDelegate ${configPda.toBase58()} and rerun the same command. No transactions sent.`);
    };
    await checkCollection();
    if (reuseProgramId) {
      await assertExecutableProgram(connection, programPk, 'box_minter');
    } else {
      const tempKeypairPath = writeTempKeypairFile(payer);
      deploymentCleanup.setTempKeypairPath(tempKeypairPath);
      const toolEnv = {
        ...(solanaBinDir ? { PATH: `${solanaBinDir}:${process.env.PATH || ''}` } : {}),
        ANCHOR_WALLET: tempKeypairPath, NO_DNA: '1',
      };
      buildWorkspace = createSolanaBuildWorkspace({
        onchainDirectory: onchainDir, freshIdentity: { programId, cluster }, env: toolEnv,
      });
      await buildWorkspace.testHost(run);
      const artifact = await buildWorkspace.build(run);
      if (resources.existingCollection) await checkCollection();
      journal.assertCurrent();
      checkInputs();
      await ensureFreshDropProgram({
        connection, programId: programPk, payer: payer.publicKey, prepareProgramKeypair, artifact,
        minimumSlot: journal.minimumSlot,
        recorded: journal.program, record: journal.recordProgram, allowRetry: retryProgram === programId,
        deploy: programKeypair => {
          checkInputs();
          run('solana', ['program', 'deploy', artifact.path, '--program-id', programKeypair,
            '--url', rpcUrlForApps, '--keypair', tempKeypairPath, '--commitment', 'finalized'], { cwd: onchainDir, env: toolEnv });
        },
      });
      console.log('Verified deployed program:', programId);
    }

    if (dropCfg.paymentRouting) {
      await assertSplitPaymentsV1Capability({
        connection,
        programId: programPk,
        feePayer: payer.publicKey,
      });
    }
    assertCollectionRoyaltyCreatorsUnchanged(creators, (await readCollection()).creators);
    const initializeArgs = {
      ...mint,
      programId: programPk,
      admin: payer.publicKey,
      treasury,
      coreCollection: resolvedCoreCollection,
      priceLamports,
      discountPriceLamports,
      discountMerkleRoot: discountMerkle.root,
      dropSeed,
    };
    const initIx = mintProceeds
      ? buildInitializeSplitPaymentsV1Ix({ ...initializeArgs, mintProceeds })
      : buildInitializeIx(initializeArgs);

    const proof = { ...discountMerkle, filePath: discountMerkleDataset.filePath };
    const saveProof = () => writeDiscountMerkleJson(proof);
    const deliveryLut = await deployDropResources({
      ...collectionPlan, connection, programId: programPk, treasury,
      tree: receiptsTreeConfig, existingConfig: !!preflightCfgInfo, initialize: initIx,
      validateConfig: data => assertExistingConfigMatchesResume({ ...initializeArgs, data, mintProceeds }),
      saveProof,
    });
    console.log('Config PDA:', configPda.toBase58());
    console.log(`RECEIPTS_MERKLE_TREE=${receiptsTree.toBase58()}`);
    console.log(`DELIVERY_LOOKUP_TABLE=${deliveryLut.toBase58()}`);
    journal.prepareRegistration({ ...boxMinterConfig, deliveryLookupTable: deliveryLut.toBase58() });
    const registryWrittenPath = await finalizeDiscountMerkleAndDeploymentRegistry({
      ...proof,
      commitRegistryChanges: () => commitFundedDeployment({
        root,
        lockedRegistry,
        drop: boxMinterConfig,
        lookupTable: deliveryLut,
        readPoolMinted: resources.readPoolMinted,
        reuse: reusableProgram ? { referenceDropId: programSelection.referenceDropId } : null,
      }),
    });

    const registered = await readDeploymentDropRegistry(registryWrittenPath);
    recovery.complete(registered.drops[dropId], saveProof);
    console.log(`Registered ${dropId} in ${path.relative(root, registryWrittenPath)}`);
  } finally {
    deploymentCleanup.cleanup();
  }
}

if (import.meta.main) {
  runStandardDropDeployment(process.argv.slice(2)).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
