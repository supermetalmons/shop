import { createHash } from 'node:crypto';
import { PublicKey, SystemProgram, type AccountInfo } from '@solana/web3.js';
import bs58 from 'bs58';
import { SOLANA_GENESIS_HASHES } from '../../shared/solanaGenesis.ts';
import { resolveScriptHeliusRpcUrl, resolveScriptSolanaRpcUrl, type ScriptSolanaRpcOptions } from './solanaRpcEnvironment.ts';
import {
  SOLANA_LEGACY_RETIREMENT_SLOT,
  SOLANA_RETIRED_PROGRAMS,
  SOLANA_SHARED_MINTER_PROGRAM,
} from '../../shared/solanaProgramLineage.ts';

export const SOLANA_LEGACY_RETIREMENT_SIGNATURE = '5CmEQJ9s8djMyhnUi548jUsfrKjoLkZAuvsweGeHxgDtnjZxJkY9a39ur3CoWgo4xeoMB1g1S2J1PRtP9TLAKWvy';

export const MAINNET_GENESIS = SOLANA_GENESIS_HASHES['mainnet-beta'];
export const ADMIN = 'kPG2L5zuxqNkvWvJNptbkqnPhk4nGjnGp7jwDFZPQgx';
export const UPGRADEABLE_LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111';
export const MPL_CORE = 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d';
export const ACCOUNT_COMPRESSION = 'mcmt6YrQEMKw8Mw43FmpRLmf7BqRnFMKmAcbxE3xkAW';
export const BUBBLEGUM = 'BGUMAp9Gq7iTEuizy4pqaxsTyUCBK68MDfK752saRPUY';

export function createMainnetUriVerificationRpc({ env = process.env, root }: Pick<ScriptSolanaRpcOptions, 'env' | 'root'> = {}) {
  const options = { cluster: 'mainnet-beta' as const, env, root };
  const explicitUrl = env.MAINNET_RPC_URL?.trim();
  const rpcUrl = resolveScriptSolanaRpcUrl({ ...options, explicitUrl });
  const dasUrl = explicitUrl ? rpcUrl : resolveScriptHeliusRpcUrl(options);
  let sequence = 0;

  async function rpc<T>(method: string, params: unknown = []): Promise<T> {
    const endpoint = method === 'searchAssets' ? dasUrl : rpcUrl;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const response = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++sequence, method, params }),
      }).catch(() => { throw new Error(`${method}: RPC request failed`); });
      const payload = response.ok
        ? await response.json().catch(() => { throw new Error(`${method}: invalid RPC response`); }) as { result?: T; error?: { code?: number } }
        : undefined;
      if (response.ok && !payload?.error) return payload?.result as T;
      const code = payload?.error?.code;
      if (response.status !== 429 && response.status < 500 && code !== 429 && code !== -32005) {
        throw new Error(`${method}: ${typeof code === 'number' ? `RPC error ${code}` : `HTTP ${response.status}`}`);
      }
      if (attempt === 7) throw new Error(`${method}: RPC retry limit exceeded`);
      const retryAfter = Number(response.headers.get('retry-after'));
      const delay = Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter * 1_000
        : Math.min(6_000, 250 * 2 ** attempt) + Math.floor(Math.random() * 200);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    throw new Error(`${method}: unreachable retry state`);
  }

  return { rpc, sanitizedRpc: new URL(rpcUrl).origin };
}

const CONFIG_DISCRIMINATOR = Buffer.from([62, 29, 116, 188, 219, 247, 48, 227]);
const TREE_CONFIG_DISCRIMINATOR = Buffer.from([122, 245, 175, 248, 171, 34, 0, 207]);

export type Asset = Record<string, any>;
type RetiredProgram = (typeof SOLANA_RETIRED_PROGRAMS)[number];
type DropKind = RetiredProgram['dropId'] | 'card_nft_2';

export type ProgramAttestation = Readonly<{
  address: string;
  programData: string;
  deploymentSlot: number;
  elfSha256: string;
  authority: string;
  upgradeSignature: string;
}>;

type UriPath = {
  kind: 'box' | 'figure';
  corePath: string;
  receiptPath: string;
  maximum: 'supply' | 'figures';
};

export type DropSpec = {
  dropId: DropKind;
  program: string;
  programData: string;
  deploymentSlot: number;
  elfSha256: string;
  programAttestation: ProgramAttestation;
  config: string;
  configBytes: number;
  configSha256: string;
  configHasItemsPerBox: boolean;
  collection: string;
  collectionUpdateAuthority: string;
  receiptsTree: string;
  receiptsTreeConfig: string;
  legacyBase: string;
  canonicalBase: string;
  paths: UriPath[];
  fixedMaximumFigures?: number;
  coreAuthority: string;
  historicalCoreAuthority?: string;
};

const [littleSwagBoxes, ponchoDrifella] = SOLANA_RETIRED_PROGRAMS;

export const MAINNET_PROGRAM_ATTESTATIONS: Readonly<Record<DropKind, ProgramAttestation>> = Object.freeze({
  little_swag_boxes: Object.freeze({
    address: littleSwagBoxes.legacyProgramId,
    programData: '2u35tdkjBJkT79tdT58XeNEw216B82BPVmMeD8WoEfa6',
    deploymentSlot: 437_191_823,
    elfSha256: '0b0b2572727d787e6c78c462afbab6d5d88124ada7b8cf65b1df94f90bbd974f',
    authority: ADMIN,
    upgradeSignature: '44x6htchVQ7US11rtPp1H5a2SJqhUr3xXPZSzCqAmkPJcXM8ckgiLxDdAMWMN1duNgu8bDTuKeTxXe7oLmve1uHe',
  }),
  poncho_drifella: Object.freeze({
    address: ponchoDrifella.legacyProgramId,
    programData: '3rmLDxbb6AFQfAKjWMjvFF7axnXBJYBigATFdCSm9Mvv',
    deploymentSlot: 437_216_909,
    elfSha256: '705a938ea341c07b2469bda68f6b229bc68976202c335a17fa697b46469292fc',
    authority: ADMIN,
    upgradeSignature: '3dKajKrvf8JEoVT8Bgcoiw5pcByeWtMyTdjSN97wKCnoeK5yRP1RYHojmeX8be4pXcc4dDTnHhiwCmenGmNhG9sW',
  }),
  card_nft_2: Object.freeze({
    address: SOLANA_SHARED_MINTER_PROGRAM,
    programData: 'EoFbiCxRabimw8NHUNcdtMuVTuxVcriZSFZys4GvkWMK',
    deploymentSlot: 480_543_536,
    elfSha256: '1cceabd4de26008ab065fbe6275152b68690438a2d995596da84601bb2978935',
    authority: ADMIN,
    upgradeSignature: '49S6w8dtdHAPBni4xxWJ8NxgKDQhq3WE7f7fbR1fAJHz5JqAqt86J49z28ajk9VpiaujCdzd9KJDsFGkrE9woFjz',
  }),
});

export type DecodedConfig = {
  admin: string;
  treasury: string;
  coreCollection: string;
  maxSupply: number;
  maxPerTx: number;
  itemsPerBox: number;
  minted: number;
  namePrefix: string;
  symbol: string;
  uriBase: string;
};

export type InventorySummary = {
  pages: number;
  total: number;
  liveCore: number;
  liveReceipts: number;
  burnedCore: number;
  burnedReceipts: number;
  canonicalLiveCore: number;
  canonicalLiveReceipts: number;
  canonicalBurnedCore: number;
  canonicalBurnedReceipts: number;
  legacyBurnedCore: number;
  legacyBurnedReceipts: number;
  mutableLegacy: string[];
  liveCoreAssets: Asset[];
};

function migrationProgram(dropId: DropKind) {
  const programAttestation = MAINNET_PROGRAM_ATTESTATIONS[dropId];
  return {
    dropId,
    program: programAttestation.address,
    programData: programAttestation.programData,
    deploymentSlot: programAttestation.deploymentSlot,
    elfSha256: programAttestation.elfSha256,
    programAttestation,
  };
}

function historicalDrop(program: RetiredProgram) {
  return {
    ...migrationProgram(program.dropId),
    config: program.legacyConfig,
    collection: program.collection,
    collectionUpdateAuthority: program.legacyConfig,
    receiptsTree: program.tree,
    coreAuthority: program.legacyConfig,
    canonicalBase: `https://cdn.lil.org/nft/${program.dropId}`,
    paths: [
      { kind: 'box', corePath: '/json/boxes/', receiptPath: '/json/receipts/boxes/', maximum: 'supply' },
      { kind: 'figure', corePath: '/json/figures/', receiptPath: '/json/receipts/figures/', maximum: 'figures' },
    ] satisfies UriPath[],
  };
}

export const MAINNET_URI_DROPS: readonly DropSpec[] = Object.freeze([
  {
    ...historicalDrop(littleSwagBoxes),
    configBytes: 289,
    configSha256: '8654ebab1f6870156bc412e231a16ec9ff5f54be6cf3e7dfdc2379c3c6fee613',
    configHasItemsPerBox: false,
    receiptsTreeConfig: '61nRmLFVKe7x63Frz9TM2AkGSTmuDyYAuppAwZUee5tX',
    legacyBase: 'https://assets.mons.link/drops/lsb',
    fixedMaximumFigures: 999,
  },
  {
    ...historicalDrop(ponchoDrifella),
    configBytes: 307,
    configSha256: 'b94040fb4d1bf8d68b7cb17e93ebaad9cffb8bf315d729d2b7760d43ee60c068',
    configHasItemsPerBox: true,
    receiptsTreeConfig: '3ZDjwqjnahBUPhprv8WXt2jAyJahQo2TEEfPAwTnTRNp',
    legacyBase: 'https://assets.mons.link/drops/poncho',
  },
  {
    ...migrationProgram('card_nft_2'),
    deploymentSlot: 437_244_047,
    elfSha256: 'a11f08436c0c1f7da6d3254f5191ba297a7d73b243bd14f3f81622c61eb5cb66',
    config: '5Wm8XacaTagt9UTdYuGSUmVk87GgMLeyeV5JerzjTNqm',
    configBytes: 376,
    configSha256: '8d2bb5abe151e5255d0bc5c97af90bef8b23d1a4b63858f4bf60a7dcdcbf3627',
    configHasItemsPerBox: true,
    collection: 'EAzEpagtyeRAx9npnpVMpygoA8ouX7DRpLTghhPvYTiu',
    collectionUpdateAuthority: ADMIN,
    receiptsTree: 'EsGrHZjZzHmxzCSrqjyzuBBC4oAq3yS87ZNF1JdvDBh',
    receiptsTreeConfig: 'HQxfJuE57mGh96UJ6eBAusRVLjX4sSZwQxfn6moW5N9i',
    legacyBase: 'https://assets.mons.link/drops/cardnft2/json',
    canonicalBase: 'https://cdn.lil.org/nft/card_nft_2/json',
    paths: [
      { kind: 'box', corePath: '/b', receiptPath: '/rb', maximum: 'supply' },
      { kind: 'figure', corePath: '/f', receiptPath: '/rf', maximum: 'figures' },
    ],
    coreAuthority: ADMIN,
  },
]);

export const KNOWN_DEPLOYMENT_BUFFERS = Object.freeze([
  '8882Y4L1wT1a17w7zTERVpaiYHXRG5A5CQrW1PxFUZ6k',
  'FmysLeXppJqRokBzVg7Qz22UNJcXpGb8rqQrffxC7kuW',
  '2Kn4q1ND69HzBYq2UBb9VS9gAgZUFcYrtryXTzS54Mcb',
  '8WQ3QaEVyeUkDMfmBGycdeNRkKG2zKnzATeBjjH1zLkP',
  'DECub82hX8qFRo2rA5BDHLVQJWeh5cCdWSMpupMoEcmJ',
]);

export function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function readString(data: Buffer, offset: number): { value: string; offset: number } {
  if (offset + 4 > data.length) throw new Error('String length exceeds account data');
  const length = data.readUInt32LE(offset);
  const start = offset + 4;
  const end = start + length;
  if (end > data.length) throw new Error('String exceeds account data');
  return { value: data.subarray(start, end).toString('utf8'), offset: end };
}

function decodeConfig(spec: DropSpec, data: Buffer): DecodedConfig {
  if (data.length !== spec.configBytes) {
    throw new Error(`${spec.dropId} config is ${data.length} bytes, expected ${spec.configBytes}`);
  }
  if (!data.subarray(0, 8).equals(CONFIG_DISCRIMINATOR)) {
    throw new Error(`${spec.dropId} config discriminator mismatch`);
  }
  let offset = 8;
  const pubkey = () => {
    if (offset + 32 > data.length) throw new Error('Config public key exceeds account data');
    const value = new PublicKey(data.subarray(offset, offset + 32)).toBase58();
    offset += 32;
    return value;
  };
  const admin = pubkey();
  const treasury = pubkey();
  const coreCollection = pubkey();
  offset += 8 + 8 + 32;
  if (offset + 5 > data.length) throw new Error('Config numeric fields exceed account data');
  const maxSupply = data.readUInt32LE(offset);
  offset += 4;
  const maxPerTx = data[offset++];
  const itemsPerBox = spec.configHasItemsPerBox ? data[offset++] : 3;
  if (offset + 4 > data.length) throw new Error('Config minted field exceeds account data');
  const minted = data.readUInt32LE(offset);
  offset += 4;
  const namePrefix = readString(data, offset);
  const symbol = readString(data, namePrefix.offset);
  const uriBase = readString(data, symbol.offset);
  return {
    admin,
    treasury,
    coreCollection,
    maxSupply,
    maxPerTx,
    itemsPerBox,
    minted,
    namePrefix: namePrefix.value,
    symbol: symbol.value,
    uriBase: uriBase.value,
  };
}

export function assertConfigState(spec: DropSpec, owner: string, data: Buffer): DecodedConfig {
  if (owner !== spec.programAttestation.address) throw new Error(`${spec.dropId} config owner mismatch`);
  if (sha256(data) !== spec.configSha256) throw new Error(`${spec.dropId} config hash mismatch`);
  const decoded = decodeConfig(spec, data);
  if (decoded.admin !== ADMIN
    || decoded.coreCollection !== spec.collection
    || decoded.uriBase !== spec.canonicalBase) {
    throw new Error(`${spec.dropId} decoded config mismatch`);
  }
  return decoded;
}

export function parseProgramData(data: Buffer): { slot: number; authority: string; payloadSha256: string } {
  if (data.length < 45 || data.readUInt32LE(0) !== 3 || data[12] !== 1) {
    throw new Error('Invalid upgradeable ProgramData account');
  }
  return {
    slot: Number(data.readBigUInt64LE(4)),
    authority: new PublicKey(data.subarray(13, 45)).toBase58(),
    payloadSha256: sha256(data.subarray(45)),
  };
}

function parseProgramAccount(data: Buffer): { programData: string } {
  if (data.length !== 36 || data.readUInt32LE(0) !== 2) {
    throw new Error('Invalid upgradeable Program account');
  }
  return { programData: new PublicKey(data.subarray(4)).toBase58() };
}

export function assertProgramState(
  spec: DropSpec,
  programOwner: string,
  executable: boolean,
  programAccountData: Buffer,
  programDataOwner: string,
  data: Buffer,
): ReturnType<typeof parseProgramData> {
  if (programOwner !== UPGRADEABLE_LOADER || !executable || programDataOwner !== UPGRADEABLE_LOADER) {
    throw new Error(`${spec.dropId} program account mismatch`);
  }
  if (parseProgramAccount(programAccountData).programData !== spec.programAttestation.programData) {
    throw new Error(`${spec.dropId} ProgramData pointer mismatch`);
  }
  const decoded = parseProgramData(data);
  if (decoded.slot !== spec.programAttestation.deploymentSlot
    || decoded.authority !== spec.programAttestation.authority
    || decoded.payloadSha256 !== spec.programAttestation.elfSha256) {
    throw new Error(`${spec.dropId} deployed program mismatch`);
  }
  return decoded;
}

export function retiredLineageSpec(spec: DropSpec): DropSpec | null {
  const retired = SOLANA_RETIRED_PROGRAMS.find((entry) => entry.dropId === spec.dropId);
  if (!retired) return null;
  const [treeConfig] = PublicKey.findProgramAddressSync([new PublicKey(retired.tree).toBuffer()], new PublicKey(BUBBLEGUM));
  if (spec.programAttestation.address !== retired.legacyProgramId ||
    spec.programAttestation.programData !== MAINNET_PROGRAM_ATTESTATIONS[retired.dropId].programData ||
    spec.config !== retired.legacyConfig || spec.collection !== retired.collection ||
    spec.receiptsTree !== retired.tree || spec.receiptsTreeConfig !== treeConfig.toBase58()) {
    throw new Error(`${spec.dropId} retired lineage differs from the recorded deployment`);
  }
  return { ...spec, collectionUpdateAuthority: ADMIN, coreAuthority: ADMIN, historicalCoreAuthority: spec.coreAuthority, paths: [...spec.paths,
    { kind: 'box', corePath: '/json/b', receiptPath: '/json/rb', maximum: 'supply' },
    { kind: 'figure', corePath: '/json/f', receiptPath: '/json/rf', maximum: 'figures' },
  ] };
}

export function assertRetiredProgramState(spec: DropSpec, programOwner: string, executable: boolean, data: Buffer, programData: Pick<AccountInfo<Buffer>, 'owner' | 'data' | 'executable'> | null): void {
  const closed = programData === null ||
    (!programData.executable && programData.owner.equals(SystemProgram.programId) && programData.data.length === 0);
  if (!retiredLineageSpec(spec) || programOwner !== UPGRADEABLE_LOADER || !executable || !closed ||
    parseProgramAccount(data).programData !== spec.programAttestation.programData) {
    throw new Error(`${spec.dropId} retired program state mismatch`);
  }
}

export function assertRetirementTransaction(value: unknown): void {
  const record = objectValue(value);
  const transaction = objectValue(record?.transaction);
  const message = objectValue(transaction?.message);
  const meta = objectValue(record?.meta);
  const header = objectValue(message?.header);
  const signatures = transaction?.signatures;
  const keys = message?.accountKeys;
  const instructions = message?.instructions;
  if (record?.slot !== SOLANA_LEGACY_RETIREMENT_SLOT || meta?.err !== null ||
    !Array.isArray(signatures) || signatures.length !== 1 || signatures[0] !== SOLANA_LEGACY_RETIREMENT_SIGNATURE ||
    !Array.isArray(keys) || keys.some((key) => typeof key !== 'string') || keys[0] !== ADMIN ||
    header?.numRequiredSignatures !== 1 || !Array.isArray(instructions) || instructions.length !== 4 ||
    (Array.isArray(message?.addressTableLookups) && message.addressTableLookups.length !== 0)) {
    throw new Error('Retirement transaction identity mismatch');
  }
  const expected = [
    ...SOLANA_RETIRED_PROGRAMS.map((spec) => ({ program: MPL_CORE, data: Buffer.from([16, 0, 0]),
      accounts: [spec.collection, ADMIN, ADMIN, ADMIN, PublicKey.default.toBase58(), MPL_CORE] })),
    ...SOLANA_RETIRED_PROGRAMS.map((spec) => ({ program: UPGRADEABLE_LOADER, data: Buffer.from([5, 0, 0, 0]),
      accounts: [MAINNET_PROGRAM_ATTESTATIONS[spec.dropId].programData, ADMIN, ADMIN, spec.legacyProgramId] })),
  ];
  instructions.forEach((raw, index) => {
    const instruction = objectValue(raw);
    const accountIndexes = instruction?.accounts;
    if (!Number.isSafeInteger(instruction?.programIdIndex) || keys[Number(instruction?.programIdIndex)] !== expected[index].program ||
      typeof instruction?.data !== 'string' || !Array.isArray(accountIndexes) ||
      accountIndexes.some((entry) => !Number.isSafeInteger(entry) || entry < 0 || entry >= keys.length)) {
      throw new Error('Retirement instruction accounts mismatch');
    }
    if (!Buffer.from(bs58.decode(instruction.data)).equals(expected[index].data) ||
      JSON.stringify(accountIndexes.map((entry) => keys[entry])) !== JSON.stringify(expected[index].accounts)) {
      throw new Error('Retirement instruction data or scope mismatch');
    }
  });
}

type UpgradeTransaction = {
  slot?: unknown;
  meta?: { err?: unknown } | null;
  transaction?: {
    signatures?: unknown;
    message?: {
      accountKeys?: unknown;
      instructions?: unknown;
    };
  };
};

function objectValue(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : null;
}

export function assertUpgradeTransaction(spec: DropSpec, value: unknown): void {
  const transaction = objectValue(value) as UpgradeTransaction | null;
  const attestation = spec.programAttestation;
  if (!transaction
    || transaction.slot !== attestation.deploymentSlot
    || !transaction.meta
    || transaction.meta.err !== null) {
    throw new Error(`${spec.dropId} upgrade transaction failed or has the wrong slot`);
  }
  const signatures = transaction.transaction?.signatures;
  if (!Array.isArray(signatures) || signatures[0] !== attestation.upgradeSignature) {
    throw new Error(`${spec.dropId} upgrade transaction signature mismatch`);
  }
  const accountKeys = transaction.transaction?.message?.accountKeys;
  if (!Array.isArray(accountKeys)) throw new Error(`${spec.dropId} malformed upgrade transaction accounts`);
  const addresses = accountKeys.map((entry) => {
    if (typeof entry === 'string') return entry;
    return objectValue(entry)?.pubkey;
  });
  if (![attestation.address, attestation.programData, UPGRADEABLE_LOADER]
    .every((address) => addresses.includes(address))) {
    throw new Error(`${spec.dropId} upgrade transaction account mismatch`);
  }
  const instructions = transaction.transaction?.message?.instructions;
  if (!Array.isArray(instructions)) throw new Error(`${spec.dropId} malformed upgrade transaction instructions`);
  const hasUpgrade = instructions.some((entry) => {
    const instruction = objectValue(entry);
    const parsed = objectValue(instruction?.parsed);
    const info = objectValue(parsed?.info);
    return instruction?.program === 'bpf-upgradeable-loader'
      && instruction?.programId === UPGRADEABLE_LOADER
      && parsed?.type === 'upgrade'
      && info?.programAccount === attestation.address
      && info?.programDataAccount === attestation.programData
      && info?.authority === attestation.authority;
  });
  if (!hasUpgrade) throw new Error(`${spec.dropId} parsed upgrade instruction mismatch`);
}

export function parseRawCollection(data: Buffer): { updateAuthority: string; name: string; uri: string } {
  if (data[0] !== 5) throw new Error(`MPL Core collection discriminator is ${data[0]}, expected 5`);
  let offset = 1;
  const updateAuthority = new PublicKey(data.subarray(offset, offset + 32)).toBase58();
  offset += 32;
  const name = readString(data, offset);
  const uri = readString(data, name.offset);
  return { updateAuthority, name: name.value, uri: uri.value };
}

export function parseRawCoreAsset(data: Buffer): {
  updateAuthorityKind: number;
  updateAuthority: string | null;
  name: string;
  uri: string;
} {
  if (data[0] !== 1) throw new Error(`MPL Core asset discriminator is ${data[0]}, expected 1`);
  let offset = 33;
  const updateAuthorityKind = data[offset++];
  let updateAuthority: string | null = null;
  if (updateAuthorityKind === 1 || updateAuthorityKind === 2) {
    updateAuthority = new PublicKey(data.subarray(offset, offset + 32)).toBase58();
    offset += 32;
  } else if (updateAuthorityKind !== 0) {
    throw new Error(`Unknown MPL Core update authority kind ${updateAuthorityKind}`);
  }
  const name = readString(data, offset);
  const uri = readString(data, name.offset);
  return { updateAuthorityKind, updateAuthority, name: name.value, uri: uri.value };
}

export function assertTreeConfig(spec: DropSpec, treeOwner: string, treeConfigOwner: string, data: Buffer): void {
  if (treeOwner !== ACCOUNT_COMPRESSION || treeConfigOwner !== BUBBLEGUM) {
    throw new Error(`${spec.dropId} receipt tree owner mismatch`);
  }
  if (data.length !== 96 || !data.subarray(0, 8).equals(TREE_CONFIG_DISCRIMINATOR)) {
    throw new Error(`${spec.dropId} receipt TreeConfig layout mismatch`);
  }
  const creator = new PublicKey(data.subarray(8, 40)).toBase58();
  const delegate = new PublicKey(data.subarray(40, 72)).toBase58();
  if (creator !== ADMIN || delegate !== ADMIN) {
    throw new Error(`${spec.dropId} receipt TreeConfig authority mismatch`);
  }
}

function strictReference(uri: string, base: string, path: string, maximum: number): number | null {
  const prefix = `${base}${path}`;
  if (!uri.startsWith(prefix) || !uri.endsWith('.json')) return null;
  const stem = uri.slice(prefix.length, -5);
  if (!/^[1-9]\d*$/.test(stem)) return null;
  const value = Number(stem);
  return Number.isSafeInteger(value) && value <= maximum ? value : null;
}

function classifyUri(
  spec: DropSpec,
  config: DecodedConfig,
  uri: string,
  receipt: boolean,
): { root: 'canonical' | 'legacy'; kind: 'box' | 'figure'; referenceId: number } | null {
  const maximumFigures = spec.fixedMaximumFigures ?? config.maxSupply * config.itemsPerBox;
  for (const rule of spec.paths) {
    const path = receipt ? rule.receiptPath : rule.corePath;
    const maximum = rule.maximum === 'supply' ? config.maxSupply : maximumFigures;
    const canonical = strictReference(uri, spec.canonicalBase, path, maximum);
    if (canonical !== null) return { root: 'canonical', kind: rule.kind, referenceId: canonical };
    const legacy = strictReference(uri, spec.legacyBase, path, maximum);
    if (legacy !== null) return { root: 'legacy', kind: rule.kind, referenceId: legacy };
  }
  return null;
}

function inCollection(asset: Asset, collection: string): boolean {
  return Array.isArray(asset.grouping) && asset.grouping.some(
    (group: any) => group?.group_key === 'collection' && group?.group_value === collection,
  );
}

function authorityIncludes(asset: Asset, address: string): boolean {
  return Array.isArray(asset.authorities) && asset.authorities.some(
    (authority: any) => authority?.address === address
      && Array.isArray(authority.scopes)
      && authority.scopes.includes('full'),
  );
}

export async function paginateDasAssets(
  fetchPage: (page: number) => Promise<any>,
  pageSize = 1_000,
): Promise<{ assets: Asset[]; pages: number }> {
  if (!Number.isInteger(pageSize) || pageSize < 1) throw new Error('Invalid DAS page size');
  const assets = new Map<string, Asset>();
  let pages = 0;
  for (let page = 1; ; page += 1) {
    const result = await fetchPage(page);
    if (!result || !Array.isArray(result.items)) throw new Error(`Malformed DAS page ${page}`);
    pages = page;
    for (const asset of result.items) {
      const id = String(asset?.id || '');
      if (!id) throw new Error(`Missing asset ID on DAS page ${page}`);
      const existing = assets.get(id);
      if (existing && JSON.stringify(existing) !== JSON.stringify(asset)) {
        throw new Error(`Conflicting duplicate DAS asset ${id}`);
      }
      assets.set(id, asset);
    }
    if (result.items.length < pageSize) break;
    if (page >= 100) throw new Error('DAS pagination exceeded 100 pages');
  }
  return { assets: [...assets.values()], pages };
}

export function scanInventory(
  spec: DropSpec,
  config: DecodedConfig,
  assets: Asset[],
  pages = 0,
): InventorySummary {
  const summary: InventorySummary = {
    pages,
    total: assets.length,
    liveCore: 0,
    liveReceipts: 0,
    burnedCore: 0,
    burnedReceipts: 0,
    canonicalLiveCore: 0,
    canonicalLiveReceipts: 0,
    canonicalBurnedCore: 0,
    canonicalBurnedReceipts: 0,
    legacyBurnedCore: 0,
    legacyBurnedReceipts: 0,
    mutableLegacy: [],
    liveCoreAssets: [],
  };
  for (const asset of assets) {
    const id = String(asset?.id || '');
    if (!id || !inCollection(asset, spec.collection)) throw new Error(`Invalid collection grouping: ${id || 'unknown'}`);
    const receipt = asset.interface === 'MplBubblegumV2';
    const core = asset.interface === 'MplCoreAsset';
    if (!core && !receipt) throw new Error(`Unexpected collection interface ${id}: ${asset.interface}`);
    const classification = classifyUri(spec, config, String(asset.content?.json_uri || ''), receipt);
    if (!classification) throw new Error(`Unexpected ${receipt ? 'receipt' : 'Core'} URI ${id}`);
    if (asset.burnt) {
      if (receipt) {
        summary.burnedReceipts += 1;
        summary[classification.root === 'legacy' ? 'legacyBurnedReceipts' : 'canonicalBurnedReceipts'] += 1;
      } else {
        summary.burnedCore += 1;
        summary[classification.root === 'legacy' ? 'legacyBurnedCore' : 'canonicalBurnedCore'] += 1;
      }
      continue;
    }
    if (!asset.mutable) throw new Error(`Live asset is immutable: ${id}`);
    if (receipt) {
      if (asset.compression?.tree !== spec.receiptsTree) throw new Error(`Receipt tree mismatch: ${id}`);
      summary.liveReceipts += 1;
      if (classification.root === 'canonical') summary.canonicalLiveReceipts += 1;
      else summary.mutableLegacy.push(id);
    } else {
      if (!authorityIncludes(asset, spec.coreAuthority) &&
        !(spec.historicalCoreAuthority && authorityIncludes(asset, spec.historicalCoreAuthority))) throw new Error(`Core authority mismatch: ${id}`);
      summary.liveCore += 1;
      summary.liveCoreAssets.push(asset);
      if (classification.root === 'canonical') summary.canonicalLiveCore += 1;
      else summary.mutableLegacy.push(id);
    }
  }
  summary.mutableLegacy.sort();
  return summary;
}

export function assertNoMutableLegacy(summary: InventorySummary, dropId: string): void {
  if (summary.mutableLegacy.length) {
    throw new Error(`${dropId} has ${summary.mutableLegacy.length} mutable legacy URI(s): ${summary.mutableLegacy.join(', ')}`);
  }
}
