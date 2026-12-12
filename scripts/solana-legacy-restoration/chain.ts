import assert from 'node:assert/strict';
import { AddressLookupTableAccount, PublicKey, type AccountInfo, type Connection, type SimulatedTransactionResponse } from '@solana/web3.js';
import bs58 from 'bs58';
import { SOLANA_SHARED_MINTER_PROGRAM, type SolanaLegacyRestorationSpec } from '../../shared/solanaLegacyRestoration.ts';
import { isAbsentOrEmptySystemAccount, SOLANA_LEGACY_RESTORATION_ADMIN } from '../shared/retiredDropImport.ts';
import { BOX_MINTER_CONFIG_ACCOUNT_SIZE_DROP_SEED, decodeBoxMinterConfigData } from '../../shared/boxMinterConfigCodec.ts';
import { MPL_CORE_PROGRAM_ADDRESS, BUBBLEGUM_PROGRAM_ADDRESS, MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS } from '../../shared/solanaProgramAddresses.ts';
import { decodeMplCoreCollectionBase, decodeMplCoreCollectionRoyalties, decodeMplCoreCollectionUpdateDelegates, readMplCoreCollectionPluginRecords } from '../shared/mplCoreCollection.ts';
import { decodeReceiptTreeState } from '../shared/receiptTree.ts';
import { assertProgramImageEquivalent } from '../shared/upgradeProgramSnapshot.ts';
import { metadataIdentity, restorationSpec, sha256, uriStepState, type AssetPlan, type FrozenAccount, type FrozenDrop, type MigrationStep, type RestorationPlan, type StepState } from './plan.ts';

const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111';
const CORE = new PublicKey(MPL_CORE_PROGRAM_ADDRESS);
const ADMIN = new PublicKey(SOLANA_LEGACY_RESTORATION_ADMIN);
const ALT = 'AddressLookupTab1e1111111111111111111111111';
export type CoreIdentity = { owner: string; collection: string; name: string; uri: string; accountSha256: string };
export type StepObservation = { state: StepState; owners: Record<string, string>; collectionFingerprint: string };

function freezeAccount(address: string, account: AccountInfo<Buffer>): FrozenAccount {
  return { address, owner: account.owner.toBase58(), bytes: account.data.length, lamports: account.lamports, dataSha256: sha256(account.data), dataBase64: account.data.toString('base64') };
}
function owned(account: AccountInfo<Buffer> | null, owner: string, label: string): AccountInfo<Buffer> {
  assert(account && account.owner.toBase58() === owner && !account.executable, `${label} is missing or has an unexpected owner`);
  return account;
}
export function parseCoreIdentity(data: Buffer): CoreIdentity {
  assert(data.length >= 75 && data[0] === 1 && data[33] === 2, 'Expected a collection-bound Core NFT');
  const owner = new PublicKey(data.subarray(1, 33)).toBase58();
  const collection = new PublicKey(data.subarray(34, 66)).toBase58();
  let offset = 66;
  const values: string[] = [];
  for (let field = 0; field < 2; field++) {
    assert(offset + 4 <= data.length);
    const length = data.readUInt32LE(offset); offset += 4;
    assert(length <= 1024 && offset + length <= data.length, 'Invalid Core metadata string');
    values.push(data.subarray(offset, offset + length).toString('utf8')); offset += length;
  }
  const sequence = data[offset++];
  assert(sequence === 0 || sequence === 1, 'Invalid Core sequence');
  if (sequence === 1) offset += 8;
  assert.equal(offset, data.length, 'NFT plugins require separate migration review');
  return { owner, collection, name: values[0], uri: values[1], accountSha256: sha256(data) };
}
export function collectionFingerprint(data: Buffer, spec: SolanaLegacyRestorationSpec): string {
  const base = decodeMplCoreCollectionBase(data);
  assert(base.updateAuthority.equals(ADMIN) && base.uri === spec.collectionMetadataUri, 'Collection root or collection metadata URI changed');
  const plugins = readMplCoreCollectionPluginRecords(data);
  assert(plugins && plugins.length === 3 && plugins.map((plugin) => plugin.pluginType).sort((a, b) => a - b).join(',') === '0,4,15', 'Unexpected collection plugins');
  const delegate = decodeMplCoreCollectionUpdateDelegates(data);
  assert(delegate?.authorityKind === 2 && delegate.delegates.some((key) => key.equals(ADMIN)), 'Collection delegation does not retain admin');
  const royalty = decodeMplCoreCollectionRoyalties(data);
  assert(royalty?.authorityKind === 3 && royalty.authorityAddress?.equals(ADMIN), 'Royalty authority changed');
  const bubblegum = plugins.find((plugin) => plugin.pluginType === 15);
  assert(bubblegum?.authorityKind === 3 && bubblegum.authorityAddress?.toBase58() === BUBBLEGUM_PROGRAM_ADDRESS, 'Bubblegum authority changed');
  return sha256(JSON.stringify({ name: base.name, uri: base.uri, authority: base.updateAuthority.toBase58(), royalties: { ...royalty, authorityAddress: royalty.authorityAddress!.toBase58(), creators: royalty.creators.map((creator) => ({ ...creator, address: creator.address.toBase58() })) }, bubblegum: { kind: bubblegum.authorityKind, address: bubblegum.authorityAddress.toBase58() } }));
}
function assertLegacyConfig(account: AccountInfo<Buffer>, spec: SolanaLegacyRestorationSpec): void {
  owned(account, spec.legacyProgramId, 'Retired config');
  assert.equal(account.data.length, spec.legacyConfigBytes);
  assert.equal(sha256(account.data), spec.legacyConfigSha256, 'Retired config differs from the attested source');
  const source = decodeBoxMinterConfigData(account.data);
  assert(new PublicKey(source.admin).equals(ADMIN));
  assert.equal(new PublicKey(source.treasury).toBase58(), spec.treasury);
  assert.equal(new PublicKey(source.coreCollection).toBase58(), spec.collection);
  assert.equal(source.maxSupply, spec.maxSupply); assert.equal(source.minted, spec.maxSupply);
  assert.equal(source.itemsPerBox, spec.itemsPerBox); assert.equal(source.uriBase, spec.legacyMetadataBase);
}
export function assertImportedConfig(account: AccountInfo<Buffer> | null, spec: SolanaLegacyRestorationSpec, sourceBytes: Buffer): void {
  const config = owned(account, SOLANA_SHARED_MINTER_PROGRAM, 'Imported config');
  assert.equal(config.data.length, BOX_MINTER_CONFIG_ACCOUNT_SIZE_DROP_SEED);
  const actual = decodeBoxMinterConfigData(config.data), source = decodeBoxMinterConfigData(sourceBytes);
  for (const field of ['admin', 'treasury', 'coreCollection', 'discountMerkleRoot'] as const) assert.deepEqual(Buffer.from(actual[field]), Buffer.from(source[field]), `Imported ${field} differs`);
  for (const field of ['priceLamports', 'discountPriceLamports', 'discountMintsPerWallet', 'maxSupply', 'maxPerTx', 'itemsPerBox', 'namePrefix', 'figureNamePrefix', 'symbol'] as const) assert.equal(actual[field], source[field], `Imported ${field} differs`);
  assert.equal(actual.minted, spec.maxSupply); assert.equal(actual.started, false); assert.equal(actual.uriBase, spec.metadataBase);
  assert.equal(Buffer.from(actual.dropSeed || []).toString('hex'), spec.dropSeed);
  const [, bump] = PublicKey.findProgramAddressSync([Buffer.from('config'), Buffer.from(spec.dropSeed, 'hex')], new PublicKey(SOLANA_SHARED_MINTER_PROGRAM));
  assert.equal(actual.bump, bump);
  assert.equal(actual.mintVariantKind, 0);
  for (const field of ['mintVariantStartIds', 'mintVariantEndIds', 'mintVariantNextIds'] as const) assert.deepEqual(actual[field], [0, 0, 0]);
  assert.equal(actual.paymentRouting?.schema, 'legacy');
}
export async function readSharedProgram(connection: Connection, expectedElf?: Uint8Array) {
  assert.equal(await connection.getGenesisHash(), MAINNET_GENESIS);
  const program = await connection.getAccountInfo(new PublicKey(SOLANA_SHARED_MINTER_PROGRAM), 'finalized');
  assert(program && program.owner.toBase58() === LOADER && program.executable && program.data.length === 36 && program.data.readUInt32LE(0) === 2, 'Shared program identity differs');
  const programData = new PublicKey(program.data.subarray(4, 36));
  const result = await connection.getAccountInfoAndContext(programData, 'finalized');
  const data = owned(result.value, LOADER, 'Shared ProgramData');
  assert(data.data.readUInt32LE(0) === 3 && data.data[12] === 1 && new PublicKey(data.data.subarray(13, 45)).equals(ADMIN), 'Shared program upgrade authority differs');
  if (expectedElf) assertProgramImageEquivalent({ localBinary: expectedElf, deployedImage: data.data.subarray(45), payloadCapacity: data.data.length - 45, label: 'Reviewed shared minter upgrade is required before restoration' });
  return { slot: result.context.slot, programData: programData.toBase58(), deploymentSlot: Number(data.data.readBigUInt64LE(4)), payloadBytes: data.data.length - 45, payloadSha256: sha256(data.data.subarray(45)), lamports: data.lamports };
}
export async function readDrop(connection: Connection, spec: SolanaLegacyRestorationSpec): Promise<{ slot: number; frozen: FrozenDrop; sharedConfig: AccountInfo<Buffer> | null }> {
  const addresses = [spec.legacyConfig, spec.collection, spec.tree, spec.treeConfig, spec.lookupTable, spec.legacyProgramData, spec.sharedConfig];
  const result = await connection.getMultipleAccountsInfoAndContext(addresses.map((address) => new PublicKey(address)), 'finalized');
  const [legacyConfig, collection, tree, treeConfig, table, retiredProgramData, sharedConfig] = result.value;
  assert(isAbsentOrEmptySystemAccount(retiredProgramData), 'Legacy ProgramData must remain retired');
  assert(legacyConfig); assertLegacyConfig(legacyConfig, spec);
  const col = owned(collection, MPL_CORE_PROGRAM_ADDRESS, 'Collection'); collectionFingerprint(col.data, spec);
  const delegates = decodeMplCoreCollectionUpdateDelegates(col.data)!;
  const merkle = owned(tree, MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS, 'Receipt tree');
  const receiptConfig = owned(treeConfig, BUBBLEGUM_PROGRAM_ADDRESS, 'Receipt tree config');
  const receipt = decodeReceiptTreeState({ merkleTreeData: merkle.data, treeConfigData: receiptConfig.data });
  assert(receipt.creator.equals(ADMIN) && receipt.delegate.equals(ADMIN) && receipt.authority.toBase58() === spec.treeConfig, 'Receipt tree authority changed');
  const lookup = owned(table, ALT, 'Lookup table');
  const lookupState = AddressLookupTableAccount.deserialize(lookup.data);
  assert(lookupState.authority?.equals(ADMIN) && lookupState.deactivationSlot === 0xffffffffffffffffn, 'Lookup table authority or activation changed');
  const importedConfig = isAbsentOrEmptySystemAccount(sharedConfig) ? null : sharedConfig;
  if (importedConfig) assertImportedConfig(importedConfig, spec, legacyConfig.data);
  return { slot: result.context.slot, sharedConfig: importedConfig, frozen: { dropId: spec.dropId, legacyConfig: freezeAccount(spec.legacyConfig, legacyConfig), collection: freezeAccount(spec.collection, col), tree: freezeAccount(spec.tree, merkle), treeConfig: freezeAccount(spec.treeConfig, receiptConfig), lookupTable: freezeAccount(spec.lookupTable, lookup), delegates: delegates.delegates.map(String), lookupAddresses: lookupState.addresses.map(String), assets: [] } };
}
export async function readAssets(connection: Connection, spec: SolanaLegacyRestorationSpec): Promise<{ slot: number; assets: Omit<AssetPlan, 'metadataSha256'>[] }> {
  const response = await connection.getProgramAccounts(CORE, { commitment: 'finalized', withContext: true, filters: [
    { memcmp: { offset: 0, bytes: bs58.encode(Uint8Array.of(1)) } },
    { memcmp: { offset: 33, bytes: bs58.encode(Buffer.concat([Buffer.from([2]), new PublicKey(spec.collection).toBuffer()])) } },
  ] });
  const assets = response.value.map(({ pubkey, account }) => {
    owned(account, MPL_CORE_PROGRAM_ADDRESS, 'NFT');
    const parsed = parseCoreIdentity(account.data);
    assert.equal(parsed.collection, spec.collection); assert.notEqual(parsed.owner, spec.legacyConfig);
    const identity = metadataIdentity(spec, parsed.uri);
    return { address: pubkey.toBase58(), ownerAtPreparation: parsed.owner, name: parsed.name, sourceUri: parsed.uri, targetUri: identity.targetUri, referenceId: identity.referenceId, kind: identity.kind, accountSha256: parsed.accountSha256 };
  }).sort((a, b) => a.address < b.address ? -1 : a.address > b.address ? 1 : 0);
  const direct = await connection.getProgramAccounts(CORE, { commitment: 'finalized', dataSlice: { offset: 0, length: 0 }, filters: [
    { memcmp: { offset: 0, bytes: bs58.encode(Uint8Array.of(1)) } },
    { memcmp: { offset: 33, bytes: bs58.encode(Buffer.concat([Buffer.from([1]), new PublicKey(spec.legacyConfig).toBuffer()])) } },
  ] });
  assert.equal(direct.length, 0, 'An NFT still has direct retired-config authority');
  return { slot: response.context.slot, assets };
}
export function stepAccounts(step: MigrationStep): string[] {
  const spec = restorationSpec(step.dropId);
  return step.kind === 'import' ? [spec.sharedConfig, spec.legacyConfig, spec.collection] : step.kind === 'delegate' ? [spec.collection] : step.kind === 'lookup-table' ? [spec.lookupTable] : [spec.collection, ...step.assetAddresses];
}
function frozenDrop(plan: RestorationPlan, step: MigrationStep): FrozenDrop {
  const drop = plan.drops.find((candidate) => candidate.dropId === step.dropId);
  assert(drop); return drop;
}
export function observeStepAccounts(plan: RestorationPlan, step: MigrationStep, values: Array<AccountInfo<Buffer> | null>): StepObservation {
  const spec = restorationSpec(step.dropId), drop = frozenDrop(plan, step);
  const source = Buffer.from(drop.legacyConfig.dataBase64, 'base64');
  const fingerprint = collectionFingerprint(Buffer.from(drop.collection.dataBase64, 'base64'), spec);
  assert.equal(values.length, stepAccounts(step).length);
  if (step.kind === 'import') {
    assertLegacyConfig(owned(values[1], spec.legacyProgramId, 'Source config'), spec);
    assert.equal(collectionFingerprint(owned(values[2], MPL_CORE_PROGRAM_ADDRESS, 'Collection').data, spec), fingerprint);
    if (isAbsentOrEmptySystemAccount(values[0])) return { state: 'needed', owners: {}, collectionFingerprint: fingerprint };
    assertImportedConfig(values[0], spec, source);
    return { state: 'complete', owners: {}, collectionFingerprint: fingerprint };
  }
  if (step.kind === 'delegate') {
    const value = owned(values[0], MPL_CORE_PROGRAM_ADDRESS, 'Collection');
    assert.equal(collectionFingerprint(value.data, spec), fingerprint);
    const current = decodeMplCoreCollectionUpdateDelegates(value.data)!.delegates.map(String);
    const target = [...new Set([...drop.delegates, spec.sharedConfig])];
    assert(JSON.stringify(current) === JSON.stringify(drop.delegates) || JSON.stringify(current) === JSON.stringify(target), 'Collection delegates changed outside the reviewed operation');
    return { state: JSON.stringify(current) === JSON.stringify(target) ? 'complete' : 'needed', owners: {}, collectionFingerprint: fingerprint };
  }
  if (step.kind === 'lookup-table') {
    const value = owned(values[0], ALT, 'Lookup table');
    const table = AddressLookupTableAccount.deserialize(value.data);
    assert(table.authority?.equals(ADMIN) && table.deactivationSlot === 0xffffffffffffffffn);
    const current = table.addresses.map(String), target = [...new Set([...drop.lookupAddresses, SOLANA_SHARED_MINTER_PROGRAM, spec.sharedConfig])];
    assert(JSON.stringify(current) === JSON.stringify(drop.lookupAddresses) || JSON.stringify(current) === JSON.stringify(target), 'Lookup table changed outside the reviewed operation');
    return { state: JSON.stringify(current) === JSON.stringify(target) ? 'complete' : 'needed', owners: {}, collectionFingerprint: fingerprint };
  }
  assert.equal(collectionFingerprint(owned(values[0], MPL_CORE_PROGRAM_ADDRESS, 'Collection').data, spec), fingerprint);
  const assets = step.assetAddresses.map((address) => drop.assets.find((asset) => asset.address === address)!);
  const owners: Record<string, string> = {};
  const uris = assets.map((asset, index) => {
    assert(asset);
    const parsed = parseCoreIdentity(owned(values[index + 1], MPL_CORE_PROGRAM_ADDRESS, 'NFT').data);
    assert.equal(parsed.collection, spec.collection); assert.equal(parsed.name, asset.name);
    owners[asset.address] = parsed.owner;
    return parsed.uri;
  });
  return { state: uriStepState(assets, uris), owners, collectionFingerprint: fingerprint };
}
export async function observeStep(connection: Connection, plan: RestorationPlan, step: MigrationStep, minContextSlot?: number): Promise<StepObservation> {
  const result = await connection.getMultipleAccountsInfoAndContext(stepAccounts(step).map((address) => new PublicKey(address)), { commitment: 'finalized', ...(minContextSlot === undefined ? {} : { minContextSlot }) });
  return observeStepAccounts(plan, step, result.value);
}
export function validateStepSimulation(plan: RestorationPlan, step: MigrationStep, observation: StepObservation, result: SimulatedTransactionResponse): void {
  assert.equal(result.err, null); assert(result.accounts);
  const after = observeStepAccounts(plan, step, result.accounts.map((value) => value && value.lamports !== 0 ? { ...value, owner: new PublicKey(value.owner), data: Buffer.from(value.data[0], 'base64') } as AccountInfo<Buffer> : null));
  assert.equal(after.state, 'complete');
  assert.equal(after.collectionFingerprint, observation.collectionFingerprint);
  assert.deepEqual(after.owners, observation.owners, 'Migration simulation changed NFT ownership');
}
export async function verifyPlanCompletion(connection: Connection, plan: RestorationPlan, elf: Uint8Array) {
  await readSharedProgram(connection, elf);
  const ownershipChanges: { asset: string; preparedOwner: string; currentOwner: string }[] = [];
  for (const drop of plan.drops) {
    const spec = restorationSpec(drop.dropId), current = await readDrop(connection, spec);
    assert(current.sharedConfig, 'Imported config is missing');
    assert.equal(current.frozen.legacyConfig.dataSha256, drop.legacyConfig.dataSha256);
    assert.equal(collectionFingerprint(Buffer.from(current.frozen.collection.dataBase64, 'base64'), spec), collectionFingerprint(Buffer.from(drop.collection.dataBase64, 'base64'), spec));
    assert.deepEqual(current.frozen.delegates, [...new Set([...drop.delegates, spec.sharedConfig])]);
    const assets = await readAssets(connection, spec);
    assert.deepEqual(assets.assets.map((asset) => asset.address), drop.assets.map((asset) => asset.address).sort(), 'Live NFT inventory changed; reconcile holder operations before completion');
    for (const asset of assets.assets) {
      const expected = drop.assets.find((row) => row.address === asset.address)!;
      assert.equal(asset.sourceUri, expected.targetUri); assert.equal(asset.name, expected.name);
      if (asset.ownerAtPreparation !== expected.ownerAtPreparation) ownershipChanges.push({ asset: asset.address, preparedOwner: expected.ownerAtPreparation, currentOwner: asset.ownerAtPreparation });
    }
    assert.deepEqual(current.frozen.lookupAddresses, [...new Set([...drop.lookupAddresses, SOLANA_SHARED_MINTER_PROGRAM, spec.sharedConfig])]);
  }
  return { completed: true, nftCount: plan.drops.reduce((total, drop) => total + drop.assets.length, 0), ownershipChanges };
}
