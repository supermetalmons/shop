import { createHash } from 'node:crypto';
import { AddressLookupTableProgram, ComputeBudgetProgram, PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import { SOLANA_LEGACY_RESTORATION_SPECS, SOLANA_LEGACY_RETIREMENT_SLOT, SOLANA_SHARED_MINTER_PROGRAM, type SolanaLegacyRestorationSpec } from '../../shared/solanaLegacyRestoration.ts';
import { MPL_CORE_PROGRAM_ADDRESS } from '../../shared/solanaProgramAddresses.ts';
import { buildImportRetiredDropInstruction, SOLANA_LEGACY_RESTORATION_ADMIN, SOLANA_LEGACY_RETIREMENT_SIGNATURE } from '../shared/retiredDropImport.ts';
import { mplCorePluginUpdateDelegate } from '../shared/mplCoreCollection.ts';
import { buildTransaction } from '../ops/worker-transaction/transaction.ts';

const PLAN_VERSION = 1;
const MAX_URI_BATCH_ASSETS = 8;
const DEFAULT_MAX_FEE_LAMPORTS = 10_000;
const CORE = new PublicKey(MPL_CORE_PROGRAM_ADDRESS);
const ADMIN = new PublicKey(SOLANA_LEGACY_RESTORATION_ADMIN);

export type FrozenAccount = { address: string; owner: string; bytes: number; lamports: number; dataSha256: string; dataBase64: string };
export type AssetPlan = { address: string; ownerAtPreparation: string; name: string; sourceUri: string; targetUri: string; referenceId: number; kind: 'box' | 'figure'; accountSha256: string; metadataSha256: string };
export type FrozenDrop = { dropId: SolanaLegacyRestorationSpec['dropId']; legacyConfig: FrozenAccount; collection: FrozenAccount; tree: FrozenAccount; treeConfig: FrozenAccount; lookupTable: FrozenAccount; delegates: string[]; lookupAddresses: string[]; assets: AssetPlan[] };
export type EncodedInstruction = { programId: string; keys: { address: string; isSigner: boolean; isWritable: boolean }[]; data: string };
export type StepKind = 'import' | 'delegate' | 'uris' | 'lookup-table';
export type MigrationStep = { id: string; kind: StepKind; dropId: SolanaLegacyRestorationSpec['dropId']; assetAddresses: string[]; instructions: EncodedInstruction[]; transactionBytes: number; computeUnitLimit: number; maxFeeLamports: number; estimatedFeeLamports: number | null; additionalRentLamports: number };
export type RestorationPlan = {
  version: 1; cluster: 'mainnet-beta'; authority: string; preparedAt: string; preparationSlot: number;
  retirement: { signature: string; slot: number; receiptSha256: string };
  buildEvidence: { file: 'build-report.json'; sha256: string };
  sharedProgram: { programId: string; programData: string; observedDeploymentSlot: number; observedPayloadSha256: string; observedPayloadBytes: number; observedLamports: number; expectedElfSha256: string; expectedElfBytes: number; minimumExtendBytes: number; estimatedProgramRentLamports: number };
  sourceHashes: Record<string, string>; cdnManifestSha256: string; drops: FrozenDrop[]; steps: MigrationStep[];
};

export function sha256(bytes: string | Uint8Array): string { return createHash('sha256').update(bytes).digest('hex'); }
export function planHash(plan: RestorationPlan): string { return sha256(JSON.stringify(plan)); }
export function restorationSpec(dropId: string): SolanaLegacyRestorationSpec {
  const result = SOLANA_LEGACY_RESTORATION_SPECS.find((spec) => spec.dropId === dropId);
  if (!result) throw new Error('Only Little Swag Boxes and Poncho Drifella can be restored.');
  return result;
}
function requireHash(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new Error(`Invalid ${label}.`);
}
export function metadataIdentity(spec: SolanaLegacyRestorationSpec, uri: string): { kind: 'box' | 'figure'; referenceId: number; targetUri: string } {
  for (const [kind, legacy, compact] of [['box', 'boxes', 'b'], ['figure', 'figures', 'f']] as const) {
    const prefixes = [`${spec.legacyMetadataBase}/json/${legacy}/`, `${spec.historicalMetadataBase}/json/${legacy}/`, `${spec.metadataBase}/${compact}`];
    for (const prefix of prefixes) {
      if (!uri.startsWith(prefix) || !uri.endsWith('.json')) continue;
      const suffix = uri.slice(prefix.length, -5);
      if (!/^[1-9]\d*$/.test(suffix)) continue;
      const referenceId = Number(suffix);
      const maximum = spec.maxSupply * (kind === 'figure' ? spec.itemsPerBox : 1);
      if (!Number.isSafeInteger(referenceId) || referenceId > maximum) throw new Error('NFT reference is outside its drop supply.');
      return { kind, referenceId, targetUri: `${spec.metadataBase}/${compact}${referenceId}.json` };
    }
  }
  throw new Error('NFT URI is not a reviewed box or figure identity.');
}
function encodeInstruction(instruction: TransactionInstruction): EncodedInstruction {
  return { programId: instruction.programId.toBase58(), keys: instruction.keys.map((key) => ({ address: key.pubkey.toBase58(), isSigner: key.isSigner, isWritable: key.isWritable })), data: instruction.data.toString('base64') };
}
export function decodeInstruction(instruction: EncodedInstruction): TransactionInstruction {
  return new TransactionInstruction({ programId: new PublicKey(instruction.programId), keys: instruction.keys.map((key) => ({ pubkey: new PublicKey(key.address), isSigner: key.isSigner, isWritable: key.isWritable })), data: Buffer.from(instruction.data, 'base64') });
}
function buildAssetUriUpdate(spec: SolanaLegacyRestorationSpec, asset: Pick<AssetPlan, 'address' | 'sourceUri' | 'targetUri'>): TransactionInstruction {
  if (metadataIdentity(spec, asset.sourceUri).targetUri !== asset.targetUri) throw new Error('NFT target URI does not match its original identity.');
  const uri = Buffer.from(asset.targetUri);
  const length = Buffer.alloc(4); length.writeUInt32LE(uri.length);
  return new TransactionInstruction({ programId: CORE, keys: [
    { pubkey: new PublicKey(asset.address), isSigner: false, isWritable: true },
    { pubkey: new PublicKey(spec.collection), isSigner: false, isWritable: false },
    { pubkey: ADMIN, isSigner: true, isWritable: true },
    { pubkey: ADMIN, isSigner: true, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: CORE, isSigner: false, isWritable: false },
  ], data: Buffer.concat([Buffer.from([15, 0, 1]), length, uri, Buffer.from([0])]) });
}
function buildDelegateUpdate(spec: SolanaLegacyRestorationSpec, delegates: readonly string[]): TransactionInstruction {
  if (!delegates.includes(SOLANA_LEGACY_RESTORATION_ADMIN) || new Set(delegates).size !== delegates.length) throw new Error('Existing collection delegates must retain the admin without duplicates.');
  const union = [...new Set([...delegates, spec.sharedConfig])];
  return new TransactionInstruction({ programId: CORE, keys: [
    { pubkey: new PublicKey(spec.collection), isSigner: false, isWritable: true },
    { pubkey: ADMIN, isSigner: true, isWritable: true },
    { pubkey: ADMIN, isSigner: true, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    { pubkey: CORE, isSigner: false, isWritable: false },
  ], data: Buffer.concat([Buffer.from([7]), mplCorePluginUpdateDelegate(union.map((address) => new PublicKey(address)))]) });
}
function stepInstructions(spec: SolanaLegacyRestorationSpec, drop: FrozenDrop, kind: StepKind, addresses: readonly string[]): { instructions: TransactionInstruction[]; computeUnitLimit: number } {
  let instructions: TransactionInstruction[];
  let computeUnitLimit = 100_000;
  switch (kind) {
    case 'import': instructions = [buildImportRetiredDropInstruction(spec)]; break;
    case 'delegate': instructions = [buildDelegateUpdate(spec, drop.delegates)]; break;
    case 'lookup-table': {
      const missing = [SOLANA_SHARED_MINTER_PROGRAM, spec.sharedConfig].filter((address) => !drop.lookupAddresses.includes(address));
      instructions = [AddressLookupTableProgram.extendLookupTable({ lookupTable: new PublicKey(spec.lookupTable), authority: ADMIN, payer: ADMIN, addresses: missing.map((address) => new PublicKey(address)) })];
      break;
    }
    case 'uris': {
      if (!addresses.length || addresses.length > MAX_URI_BATCH_ASSETS) throw new Error('Invalid URI batch size.');
      computeUnitLimit = 60_000 + 40_000 * addresses.length;
      instructions = addresses.map((address) => {
        const asset = drop.assets.find((row) => row.address === address);
        if (!asset) throw new Error('URI batch contains an asset outside the frozen inventory.');
        return buildAssetUriUpdate(spec, asset);
      });
      break;
    }
  }
  return { instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnitLimit }), ...instructions], computeUnitLimit };
}
function makeStep(spec: SolanaLegacyRestorationSpec, drop: FrozenDrop, kind: StepKind, index: number, assetAddresses: string[] = []): MigrationStep {
  const { instructions, computeUnitLimit } = stepInstructions(spec, drop, kind, assetAddresses);
  const transaction = buildTransaction(SOLANA_LEGACY_RESTORATION_ADMIN, instructions, '11111111111111111111111111111111');
  return { id: `${spec.selector}-${kind}-${String(index).padStart(4, '0')}`, kind, dropId: spec.dropId, assetAddresses, instructions: instructions.map(encodeInstruction), transactionBytes: transaction.serialize().length, computeUnitLimit, maxFeeLamports: DEFAULT_MAX_FEE_LAMPORTS, estimatedFeeLamports: null, additionalRentLamports: 0 };
}
export function buildMigrationSteps(drops: readonly FrozenDrop[]): MigrationStep[] {
  const assetAddresses = drops.flatMap((drop) => drop.assets.map((asset) => asset.address));
  if (new Set(assetAddresses).size !== assetAddresses.length) throw new Error('Duplicate NFT in the migration inventory.');
  const result: MigrationStep[] = [];
  for (const drop of drops) {
    const spec = restorationSpec(drop.dropId);
    result.push(makeStep(spec, drop, 'import', 0));
    if (!drop.delegates.includes(spec.sharedConfig)) result.push(makeStep(spec, drop, 'delegate', 0));
    const pending = drop.assets.filter((asset) => asset.sourceUri !== asset.targetUri).sort((a, b) => a.address < b.address ? -1 : a.address > b.address ? 1 : 0);
    let batch: string[] = [], batchIndex = 0;
    for (const asset of pending) {
      const candidate = [...batch, asset.address];
      try {
        makeStep(spec, drop, 'uris', batchIndex, candidate);
        batch = candidate;
      } catch (error) {
        if (!batch.length) throw error;
        result.push(makeStep(spec, drop, 'uris', batchIndex++, batch));
        batch = [asset.address];
        makeStep(spec, drop, 'uris', batchIndex, batch);
      }
    }
    if (batch.length) result.push(makeStep(spec, drop, 'uris', batchIndex, batch));
    if ([SOLANA_SHARED_MINTER_PROGRAM, spec.sharedConfig].some((address) => !drop.lookupAddresses.includes(address))) result.push(makeStep(spec, drop, 'lookup-table', 0));
  }
  return result;
}
export function validatePlan(plan: RestorationPlan): void {
  if (plan.version !== PLAN_VERSION || plan.cluster !== 'mainnet-beta' || plan.authority !== SOLANA_LEGACY_RESTORATION_ADMIN || plan.sharedProgram.programId !== SOLANA_SHARED_MINTER_PROGRAM || plan.retirement.signature !== SOLANA_LEGACY_RETIREMENT_SIGNATURE || plan.retirement.slot !== SOLANA_LEGACY_RETIREMENT_SLOT) throw new Error('Migration plan targets an unapproved network, authority, or program.');
  if (!Number.isFinite(Date.parse(plan.preparedAt)) || !Number.isSafeInteger(plan.preparationSlot) || plan.preparationSlot < SOLANA_LEGACY_RETIREMENT_SLOT) throw new Error('Invalid migration preparation state.');
  requireHash(plan.retirement.receiptSha256, 'retirement receipt hash'); requireHash(plan.cdnManifestSha256, 'CDN manifest hash'); requireHash(plan.sharedProgram.expectedElfSha256, 'shared ELF hash');
  if (plan.buildEvidence?.file !== 'build-report.json') throw new Error('Tested build evidence is required.');
  requireHash(plan.buildEvidence.sha256, 'build report hash');
  requireHash(plan.sharedProgram.observedPayloadSha256, 'observed shared program hash');
  for (const value of [plan.sharedProgram.observedDeploymentSlot, plan.sharedProgram.observedPayloadBytes, plan.sharedProgram.observedLamports, plan.sharedProgram.expectedElfBytes, plan.sharedProgram.estimatedProgramRentLamports]) if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid shared program preparation values.');
  const neededExtension = Math.max(0, plan.sharedProgram.expectedElfBytes - plan.sharedProgram.observedPayloadBytes);
  if (plan.sharedProgram.expectedElfBytes < 64 || plan.sharedProgram.expectedElfBytes > 10 * 1024 * 1024 - 45 || plan.sharedProgram.minimumExtendBytes !== (neededExtension ? Math.max(10240, neededExtension) : 0)) throw new Error('Shared program extension estimate differs.');
  if (!plan.drops.length || plan.drops.length > 2 || new Set(plan.drops.map((drop) => drop.dropId)).size !== plan.drops.length) throw new Error('Invalid or duplicate migration drops.');
  const assetAddresses = new Set<string>();
  for (const drop of plan.drops) {
    const spec = restorationSpec(drop.dropId);
    for (const [field, expected] of [['legacyConfig', spec.legacyConfig], ['collection', spec.collection], ['tree', spec.tree], ['treeConfig', spec.treeConfig], ['lookupTable', spec.lookupTable]] as const) {
      const account = drop[field];
      if (account.address !== expected || !Number.isSafeInteger(account.lamports) || account.lamports < 0 || Buffer.from(account.dataBase64, 'base64').length !== account.bytes || sha256(Buffer.from(account.dataBase64, 'base64')) !== account.dataSha256) throw new Error('Frozen account identity or hash differs.');
    }
    if (drop.legacyConfig.dataSha256 !== spec.legacyConfigSha256 || drop.legacyConfig.owner !== spec.legacyProgramId || drop.legacyConfig.bytes !== spec.legacyConfigBytes || !drop.delegates.includes(plan.authority) || new Set(drop.delegates).size !== drop.delegates.length) throw new Error('Frozen legacy source or collection delegates differ.');
    for (const asset of drop.assets) {
      const identity = metadataIdentity(spec, asset.sourceUri);
      if (assetAddresses.has(asset.address) || identity.targetUri !== asset.targetUri || identity.kind !== asset.kind || identity.referenceId !== asset.referenceId) throw new Error('Frozen NFT identity differs or occurs more than once.');
      new PublicKey(asset.address); new PublicKey(asset.ownerAtPreparation);
      requireHash(asset.accountSha256, 'NFT account hash'); requireHash(asset.metadataSha256, 'NFT metadata hash');
      assetAddresses.add(asset.address);
    }
  }
  const expected = buildMigrationSteps(plan.drops);
  if (expected.length !== plan.steps.length) throw new Error('Migration step coverage differs.');
  expected.forEach((step, index) => {
    const actual = plan.steps[index];
    for (const field of ['id', 'kind', 'dropId', 'assetAddresses', 'instructions', 'transactionBytes', 'computeUnitLimit', 'maxFeeLamports'] as const) if (JSON.stringify(step[field]) !== JSON.stringify(actual[field])) throw new Error('Migration instructions differ from the frozen scope.');
    if (actual.estimatedFeeLamports !== null && (!Number.isSafeInteger(actual.estimatedFeeLamports) || actual.estimatedFeeLamports < 0 || actual.estimatedFeeLamports > actual.maxFeeLamports)) throw new Error('Invalid migration fee estimate.');
    if (!Number.isSafeInteger(actual.additionalRentLamports) || actual.additionalRentLamports < 0) throw new Error('Invalid migration rent estimate.');
  });
}
export function operationId(plan: RestorationPlan, step: MigrationStep): string { return `restore-${planHash(plan).slice(0, 12)}-${step.id}`; }
export type StepState = 'needed' | 'complete' | 'mixed';
export function uriStepState(assets: readonly AssetPlan[], currentUris: readonly string[]): StepState {
  if (!assets.length || assets.length !== currentUris.length) throw new Error('URI state coverage differs.');
  let source = 0, target = 0;
  assets.forEach((asset, index) => {
    if (currentUris[index] === asset.targetUri) target++;
    else if (currentUris[index] === asset.sourceUri) source++;
    else throw new Error('NFT URI changed outside the frozen migration.');
  });
  return source && target ? 'mixed' : target ? 'complete' : 'needed';
}
