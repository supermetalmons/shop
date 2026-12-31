import { PublicKey, SystemProgram, TransactionInstruction, type AccountInfo } from '@solana/web3.js';
import type { ReceiptPoolDeployment } from '../../shared/deploymentRegistry.ts';
import {
  BUBBLEGUM_PROGRAM_ADDRESS,
  MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS,
  MPL_CORE_PROGRAM_ADDRESS,
  MPL_NOOP_PROGRAM_ADDRESS,
} from '../../shared/solanaProgramAddresses.ts';
import { canRead, u32LE } from './solanaInstructionData.ts';
import {
  decodeMplCoreCollectionBase,
  decodeMplCoreCollectionRoyalties,
  decodeMplCoreCollectionUpdateDelegates,
  MPL_CORE_BASE_PLUGIN_AUTHORITY_UPDATE_AUTHORITY,
  readMplCoreCollectionPluginRecords,
} from './mplCoreCollection.ts';

const BUBBLEGUM_PROGRAM_ID = new PublicKey(BUBBLEGUM_PROGRAM_ADDRESS);
const MPL_ACCOUNT_COMPRESSION_PROGRAM_ID = new PublicKey(MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS);
const MPL_CORE_PROGRAM_ID = new PublicKey(MPL_CORE_PROGRAM_ADDRESS);
const MPL_NOOP_PROGRAM_ID = new PublicKey(MPL_NOOP_PROGRAM_ADDRESS);

const MAX_ACCOUNT_BYTES = 10 * 1024 * 1024;
const MAX_V0_RECEIPT_PROOF_ACCOUNTS = 17;
const MPL_TREE_BUFFERS: Readonly<Record<number, readonly number[]>> = {
  3: [8], 5: [8],
  6: [16], 7: [16], 8: [16], 9: [16],
  10: [32], 11: [32], 12: [32], 13: [32],
  14: [64, 256, 1024, 2048],
  15: [64], 16: [64], 17: [64], 18: [64], 19: [64],
  20: [64, 256, 1024, 2048],
  24: [64, 256, 512, 1024, 2048],
  26: [512, 1024, 2048], 30: [512, 1024, 2048],
};

export function checkedReceiptTreeSpace({ maxDepth, maxBufferSize, canopyDepth }: {
  maxDepth: number; maxBufferSize: number; canopyDepth: number;
}): number {
  if (!Number.isInteger(maxDepth) || !MPL_TREE_BUFFERS[maxDepth]?.includes(maxBufferSize)) {
    throw new Error(`MPL Account Compression does not support receipt tree depth ${maxDepth} with buffer size ${maxBufferSize}.`);
  }
  if (!Number.isInteger(canopyDepth) || canopyDepth < 0 || canopyDepth >= maxDepth) {
    throw new Error('Receipt tree canopy depth must be a nonnegative integer below the tree depth.');
  }
  const proofAccounts = maxDepth - canopyDepth;
  if (proofAccounts > MAX_V0_RECEIPT_PROOF_ACCOUNTS) {
    throw new Error(
      `Receipt tree requires ${proofAccounts} proof accounts. The shop allows at most ${MAX_V0_RECEIPT_PROOF_ACCOUNTS} ` +
      `for v0 receipt claims and transfers. Increase canopyDepth to at least ${maxDepth - MAX_V0_RECEIPT_PROOF_ACCOUNTS}.`,
    );
  }
  const space = getConcurrentMerkleTreeAccountSize(maxDepth, maxBufferSize, canopyDepth);
  if (space > MAX_ACCOUNT_BYTES) {
    throw new Error(`Receipt tree requires ${space} bytes, exceeding Solana's ${MAX_ACCOUNT_BYTES}-byte account limit. Reduce canopyDepth.`);
  }
  return space;
}

export function getConcurrentMerkleTreeAccountSize(maxDepth: number, maxBufferSize: number, canopyDepth: number): number {
  // Matches @solana/spl-account-compression sizing (ConcurrentMerkleTreeHeaderDataV1 + tree + optional canopy).
  const headerSize = 4 + 4 + 32 + 8 + 1 + 5;
  const nodeSize = 40 + 32 * maxDepth;
  const treeSize = 24 + (maxBufferSize + 1) * nodeSize;
  const canopySize = canopyDepth > 0 ? Math.max((Math.pow(2, canopyDepth + 1) - 2) * 32, 0) : 0;
  return 2 + headerSize + treeSize + canopySize;
}

const IX_BUBBLEGUM_CREATE_TREE_CONFIG_V2 = Buffer.from([55, 99, 95, 215, 142, 203, 227, 205]);

export function bubblegumTreeConfigPda(merkleTree: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync([merkleTree.toBuffer()], BUBBLEGUM_PROGRAM_ID)[0];
}

export function buildCreateBubblegumTreeConfigV2Ix(args: {
  merkleTree: PublicKey;
  payer: PublicKey;
  treeCreator: PublicKey;
  maxDepth: number;
  maxBufferSize: number;
  // If undefined/null, encodes Option::None (private tree).
  isPublic?: boolean | null;
}): TransactionInstruction {
  const treeConfig = bubblegumTreeConfigPda(args.merkleTree);
  const publicOpt = args.isPublic == null ? Buffer.from([0]) : Buffer.from([1, args.isPublic ? 1 : 0]);
  const data = Buffer.concat([
    IX_BUBBLEGUM_CREATE_TREE_CONFIG_V2,
    u32LE(args.maxDepth),
    u32LE(args.maxBufferSize),
    publicOpt,
  ]);

  return new TransactionInstruction({
    programId: BUBBLEGUM_PROGRAM_ID,
    keys: [
      { pubkey: treeConfig, isSigner: false, isWritable: true },
      { pubkey: args.merkleTree, isSigner: false, isWritable: true },
      { pubkey: args.payer, isSigner: true, isWritable: true },
      { pubkey: args.treeCreator, isSigner: true, isWritable: false },
      { pubkey: MPL_NOOP_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: MPL_ACCOUNT_COMPRESSION_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
}

export type DecodedReceiptTreeState = {
  maxDepth: number;
  maxBufferSize: number;
  authority: PublicKey;
  creator: PublicKey;
  delegate: PublicKey;
  totalCapacity: number;
  numMinted: number;
  isPublic: boolean;
  version: number;
};

const BUBBLEGUM_TREE_CONFIG_V2_DISCRIMINATOR = Buffer.from([
  122, 245, 175, 248, 171, 34, 0, 207,
]);

function readSafeU64(data: Buffer, offset: number, label: string): number {
  if (!canRead(data, offset, 8)) {
    throw new Error(`Truncated ${label}`);
  }
  const value = data.readBigUInt64LE(offset);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`${label} exceeds the JavaScript safe integer range`);
  }
  return Number(value);
}

export function decodeReceiptTreeState(args: {
  merkleTreeData: Buffer;
  treeConfigData: Buffer;
}): DecodedReceiptTreeState {
  const merkle = args.merkleTreeData;
  const config = args.treeConfigData;
  if (merkle.length < 56 || merkle[0] !== 1 || merkle[1] !== 0) {
    throw new Error('Invalid concurrent Merkle tree account header');
  }
  if (
    config.length < 96 ||
    !config
      .subarray(0, BUBBLEGUM_TREE_CONFIG_V2_DISCRIMINATOR.length)
      .equals(BUBBLEGUM_TREE_CONFIG_V2_DISCRIMINATOR)
  ) {
    throw new Error('Invalid Bubblegum TreeConfig account');
  }
  return {
    maxBufferSize: merkle.readUInt32LE(2),
    maxDepth: merkle.readUInt32LE(6),
    authority: new PublicKey(merkle.subarray(10, 42)),
    creator: new PublicKey(config.subarray(8, 40)),
    delegate: new PublicKey(config.subarray(40, 72)),
    totalCapacity: readSafeU64(config, 72, 'TreeConfig totalCapacity'),
    numMinted: readSafeU64(config, 80, 'TreeConfig numMinted'),
    isPublic: config[88] !== 0,
    version: config[90],
  };
}

export function assertReceiptPoolCollectionUpdateDelegatePolicy(args: {
  data: Buffer;
  authority: PublicKey;
}): void {
  const updateDelegate = decodeMplCoreCollectionUpdateDelegates(args.data);
  if (
    !updateDelegate ||
    updateDelegate.authorityKind !==
      MPL_CORE_BASE_PLUGIN_AUTHORITY_UPDATE_AUTHORITY ||
    updateDelegate.delegates.length !== 1 ||
    !updateDelegate.delegates[0].equals(args.authority)
  ) {
    throw new Error(
      'Receipt pool collection must delegate only to its fixed authority',
    );
  }
}

export function verifyReceiptPoolAccounts(
  args: ReceiptPoolDeployment,
  [collectionInfo, merkleTreeInfo, treeConfigInfo]: (AccountInfo<Buffer> | null)[],
): DecodedReceiptTreeState {
  const authority = new PublicKey(args.authority);
  const treeConfig = bubblegumTreeConfigPda(new PublicKey(args.receiptsMerkleTree));
  if (!collectionInfo) {
    throw new Error(
      `Missing receipt pool collection ${args.collectionMint}`,
    );
  }
  if (collectionInfo.executable || !collectionInfo.owner.equals(MPL_CORE_PROGRAM_ID)) {
    throw new Error('Receipt pool collection has the wrong owner');
  }
  if (!merkleTreeInfo) {
    throw new Error(
      `Missing receipt pool Merkle tree ${args.receiptsMerkleTree}`,
    );
  }
  if (merkleTreeInfo.executable || !merkleTreeInfo.owner.equals(MPL_ACCOUNT_COMPRESSION_PROGRAM_ID)) {
    throw new Error('Receipt pool Merkle tree has the wrong owner');
  }
  if (!treeConfigInfo) {
    throw new Error(`Missing receipt pool TreeConfig ${treeConfig.toBase58()}`);
  }
  if (treeConfigInfo.executable || !treeConfigInfo.owner.equals(BUBBLEGUM_PROGRAM_ID)) {
    throw new Error('Receipt pool TreeConfig has the wrong owner');
  }

  const collection = decodeMplCoreCollectionBase(collectionInfo.data);
  if (!collection.updateAuthority.equals(authority)) {
    throw new Error('Receipt pool collection update authority mismatch');
  }
  if (
    collection.name !== args.collectionName ||
    collection.uri !== args.collectionMetadataUri
  ) {
    throw new Error(
      `Receipt pool collection identity mismatch: ${collection.name} ${collection.uri}`,
    );
  }
  const pluginRecords = readMplCoreCollectionPluginRecords(collectionInfo.data);
  if (!pluginRecords?.some((record) => record.pluginType === 15)) {
    throw new Error('Receipt pool collection is missing BubblegumV2');
  }
  const royalties = decodeMplCoreCollectionRoyalties(collectionInfo.data);
  if (
    !royalties ||
    royalties.basisPoints !== args.royaltiesBasisPoints ||
    royalties.ruleSetKind !== 0 ||
    royalties.authorityKind !==
      MPL_CORE_BASE_PLUGIN_AUTHORITY_UPDATE_AUTHORITY ||
    royalties.creators.length !== 1 ||
    royalties.creators[0].address.toBase58() !== args.royaltiesRecipient ||
    royalties.creators[0].percentage !== 100
  ) {
    throw new Error('Receipt pool collection royalties mismatch');
  }
  assertReceiptPoolCollectionUpdateDelegatePolicy({ data: collectionInfo.data, authority });

  const tree = decodeReceiptTreeState({
    merkleTreeData: merkleTreeInfo.data,
    treeConfigData: treeConfigInfo.data,
  });
  const expectedTreeSize = getConcurrentMerkleTreeAccountSize(
    args.receiptsTreeMaxDepth,
    args.receiptsTreeMaxBufferSize,
    args.receiptsTreeCanopyDepth,
  );
  if (merkleTreeInfo.data.length !== expectedTreeSize) {
    throw new Error(
      `Receipt pool Merkle tree size mismatch: expected ${expectedTreeSize}, got ${merkleTreeInfo.data.length}`,
    );
  }
  if (
    tree.maxDepth !== args.receiptsTreeMaxDepth ||
    tree.maxBufferSize !== args.receiptsTreeMaxBufferSize ||
    !tree.authority.equals(treeConfig) ||
    !tree.creator.equals(authority) ||
    !tree.delegate.equals(authority) ||
    tree.totalCapacity !== 2 ** args.receiptsTreeMaxDepth ||
    tree.numMinted > tree.totalCapacity ||
    tree.isPublic ||
    tree.version !== 1
  ) {
    throw new Error('Receipt pool Merkle tree configuration mismatch');
  }
  return tree;
}
