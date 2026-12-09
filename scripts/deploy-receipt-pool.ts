import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  clusterApiUrl,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionMessage,
  VersionedTransaction,
  type Commitment,
} from '@solana/web3.js';
import bs58 from 'bs58';
import {
  BUBBLEGUM_PROGRAM_ADDRESS,
  MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS,
  MPL_CORE_PROGRAM_ADDRESS,
  MPL_NOOP_PROGRAM_ADDRESS,
} from '../shared/solanaProgramAddresses.ts';
import {
  receiptPoolDeploymentKey,
  type ReceiptPoolDeployment,
} from '../shared/deploymentRegistry.ts';
import {
  acquireDeploymentRegistryMutationLock,
  assertReceiptPoolDropRelations,
  readDeploymentDropRegistry,
  renderReceiptPoolDeploymentsFileFromSource,
  writeDeploymentRegistryFile,
} from './shared/deploymentRegistry.ts';
import {
  parsePrivateKeyInput,
  promptMaskedInput,
  promptYConfirmation,
} from './shared/interactive.ts';
import {
  assertReceiptPoolRpcGenesisHash,
  type ReceiptPoolSolanaCluster,
  receiptPoolJournalPathSegment,
  requireReceiptPoolSpec,
  type ReceiptPoolSpec,
} from './shared/receiptPoolConfig.ts';
import {
  receiptPoolDeploymentFromSpec,
  validateReceiptPoolDeployment,
} from './shared/receiptPoolDeployment.ts';
import type { SolanaCluster } from './shared/newDropConfig.ts';
import { acquireDeploymentLock } from './shared/deploymentLock.ts';
import { runCheckoutGit } from './shared/checkoutGit.ts';
import { writeDurableJsonJournal, writeJsonOnce } from './shared/durableJsonJournal.ts';
import { prepareOperationPath, resolveOperationPath } from './shared/operationLocations.ts';
import { buildCreateMplCoreCollectionV2Ix } from './shared/mplCoreCollection.ts';
import {
  buildCreateBubblegumTreeConfigV2Ix,
  getConcurrentMerkleTreeAccountSize,
} from './shared/receiptTree.ts';

type ReceiptPoolDeployJournal = {
  version: 1;
  solanaCluster: SolanaCluster;
  receiptPoolId: string;
  collectionMint: string;
  receiptsMerkleTree: string;
  blockhash: string;
  lastValidBlockHeight: number;
  transactionSignature: string;
  createdAt: string;
};

export type ReceiptPoolJournalRetryState =
  | 'recover'
  | 'partial'
  | 'wait_for_expiry'
  | 'regenerate';

export const RECEIPT_POOL_FINALIZED_COMMITMENT =
  'finalized' as const satisfies Commitment;

export function classifyReceiptPoolJournalRetry(args: {
  collectionExists: boolean;
  treeExists: boolean;
  currentBlockHeight: number;
  lastValidBlockHeight: number;
}): ReceiptPoolJournalRetryState {
  if (args.collectionExists !== args.treeExists) return 'partial';
  if (args.collectionExists) return 'recover';
  return args.currentBlockHeight <= args.lastValidBlockHeight
    ? 'wait_for_expiry'
    : 'regenerate';
}

function requireCluster(
  value: string | undefined,
): ReceiptPoolSolanaCluster {
  if (value === 'devnet' || value === 'mainnet-beta') return value;
  throw new Error(
    'Cluster must be devnet or mainnet-beta.\nRun: npm run deploy-receipt-pool -- mons_shop_receipts devnet',
  );
}

async function assertMetadataJson(spec: ReceiptPoolSpec): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  let response: Response;
  try {
    response = await fetch(spec.collectionMetadataUri, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
  if (!response.ok) {
    throw new Error(
      `Receipt pool metadata returned ${response.status}: ${spec.collectionMetadataUri}`,
    );
  }
  const value = (await response.json()) as Record<string, unknown>;
  const properties =
    value.properties &&
    typeof value.properties === 'object' &&
    !Array.isArray(value.properties)
      ? (value.properties as Record<string, unknown>)
      : {};
  const creators = Array.isArray(properties.creators)
    ? properties.creators
    : [];
  const creator = creators[0] as Record<string, unknown> | undefined;
  const mismatches = [
    value.name === spec.collectionName ? '' : 'name',
    value.symbol === spec.collectionSymbol ? '' : 'symbol',
    value.description === spec.collectionDescription ? '' : 'description',
    value.external_url === spec.collectionExternalUrl
      ? ''
      : 'external_url',
    value.image === spec.collectionImage ? '' : 'image',
    value.seller_fee_basis_points === spec.royaltiesBasisPoints
      ? ''
      : 'seller_fee_basis_points',
    creators.length === 1 &&
    creator?.address === spec.royaltiesRecipient &&
    creator?.share === 100
      ? ''
      : 'creators',
  ].filter(Boolean);
  if (mismatches.length) {
    throw new Error(
      `Receipt pool metadata mismatch in ${mismatches.join(', ')}: ${spec.collectionMetadataUri}`,
    );
  }
}

export async function completeReceiptPoolJournal(args: {
  root: string;
  deployment: ReceiptPoolDeployment;
  journalPath: string;
  finalize: () => Promise<unknown>;
  commit?: () => Promise<void>;
  removeJournal?: (journalPath: string) => void;
}): Promise<void> {
  await args.finalize();
  await args.commit?.();
  const record = completionRecord(args.deployment);
  const { solanaCluster, receiptPoolId } = record;
  const file = completionPath(args.root, solanaCluster, receiptPoolId);
  prepareOperationPath(args.root, file);
  writeJsonOnce(file, record);
  (args.removeJournal || ((journalPath) => rmSync(journalPath, { force: true })))(
    args.journalPath,
  );
}

function completionPath(root: string, solanaCluster: SolanaCluster, receiptPoolId: string): string {
  const pool = receiptPoolJournalPathSegment({ solanaCluster, receiptPoolId });
  return resolveOperationPath(root, `receipt-pool-deployments/${pool}.completed.json`);
}

function completionRecord({ solanaCluster, receiptPoolId, collectionMint, receiptsMerkleTree }: ReceiptPoolDeployment) {
  return { version: 1, solanaCluster, receiptPoolId, collectionMint, receiptsMerkleTree };
}

function readJournal(filePath: string) {
  if (!existsSync(filePath)) return null;
  const source = readFileSync(filePath, 'utf8');
  const value = JSON.parse(source) as ReceiptPoolDeployJournal;
  if (
    value.version !== 1 ||
    !value.collectionMint ||
    !value.receiptsMerkleTree ||
    !value.blockhash ||
    !Number.isInteger(value.lastValidBlockHeight) ||
    !value.transactionSignature
  ) {
    throw new Error(`Invalid receipt pool deployment journal: ${filePath}`);
  }
  return { source, value };
}

async function commitPoolDeployment(args: {
  root: string;
  deployment: ReceiptPoolDeployment;
}): Promise<void> {
  const registryPath = path.join(
    args.root,
    'shared',
    'deploymentRegistry.ts',
  );
  const release = acquireDeploymentRegistryMutationLock({
    root: args.root,
    operation: `deploy receipt pool ${args.deployment.receiptPoolId}`,
  });
  try {
    const registry = await readDeploymentDropRegistry(registryPath);
    const key = receiptPoolDeploymentKey(
      args.deployment.solanaCluster,
      args.deployment.receiptPoolId,
    );
    const existing = registry.receiptPools[key];
    if (existing) {
      if (JSON.stringify(existing) !== JSON.stringify(args.deployment)) {
        throw new Error(`Receipt pool registry row already conflicts: ${key}`);
      }
      return;
    }
    const nextReceiptPools = {
      ...registry.receiptPools,
      [key]: args.deployment,
    };
    assertReceiptPoolDropRelations({
      drops: registry.drops,
      receiptPools: nextReceiptPools,
    });
    const nextContent = renderReceiptPoolDeploymentsFileFromSource({
      filePath: registryPath,
      existingContent: registry.sourceContent,
      receiptPools: nextReceiptPools,
    });
    writeDeploymentRegistryFile({
      filePath: registryPath,
      expectedContent: registry.sourceContent,
      nextContent,
    });
    const written = await readDeploymentDropRegistry(registryPath);
    if (
      JSON.stringify(written.receiptPools[key]) !==
      JSON.stringify(args.deployment)
    ) {
      throw new Error(`Receipt pool registry verification failed: ${key}`);
    }
  } finally {
    release();
  }
}

async function assertRequiredPrograms(
  connection: Connection,
): Promise<void> {
  const programs = [
    MPL_CORE_PROGRAM_ADDRESS,
    BUBBLEGUM_PROGRAM_ADDRESS,
    MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS,
    MPL_NOOP_PROGRAM_ADDRESS,
  ].map((address) => new PublicKey(address));
  const accounts = await connection.getMultipleAccountsInfo(programs, {
    commitment: 'confirmed',
  });
  accounts.forEach((account, index) => {
    if (!account?.executable) {
      throw new Error(
        `Required Solana program is unavailable: ${programs[index].toBase58()}`,
      );
    }
  });
}

async function main(): Promise<void> {
  const [receiptPoolId, clusterArg, ...extra] = process.argv.slice(2);
  if (!receiptPoolId || !clusterArg || extra.length) {
    throw new Error(
      'Run: npm run deploy-receipt-pool -- mons_shop_receipts devnet',
    );
  }
  const solanaCluster = requireCluster(clusterArg);
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  await runReceiptPoolDeployment(root, receiptPoolId, solanaCluster);
}

export async function runReceiptPoolDeployment(
  root: string,
  receiptPoolId: string,
  solanaCluster: ReceiptPoolSolanaCluster,
): Promise<void> {
  const spec = requireReceiptPoolSpec(receiptPoolId);
  const pool = receiptPoolJournalPathSegment({ solanaCluster, receiptPoolId: spec.receiptPoolId });
  const listing = runCheckoutGit(root, ['worktree', 'list', '--porcelain', '-z']);
  const [main, ...linked] = listing.split('\0\0').filter(Boolean).map(record => record.split('\0'));
  const primary = main?.[0].slice('worktree '.length);
  if (!primary || main.includes('bare')) {
    throw new Error('Receipt pool deployment requires a primary Git checkout.');
  }
  if (realpathSync(root) !== realpathSync(primary)) {
    throw new Error(`Run receipt pool deployments from the primary checkout: ${primary}`);
  }
  const relative = path.join('.cache', 'receipt-pool-deployments', pool);
  const journalPath = path.join(primary, relative + '.json');
  const release = acquireDeploymentLock(path.join(primary, relative + '.lock'), 'receipt pool deployment');
  try {
    const key = receiptPoolDeploymentKey(solanaCluster, spec.receiptPoolId);
    const registryFile = path.join('shared', 'deploymentRegistry.ts');
    const registry = await readDeploymentDropRegistry(path.join(primary, registryFile));
    const existing = registry.receiptPools[key];
    const completion = completionPath(primary, solanaCluster, spec.receiptPoolId);
    if (existsSync(completion) && (!existing || !isDeepStrictEqual(JSON.parse(readFileSync(completion, 'utf8')), completionRecord(existing)))) {
      throw new Error(`Restore the primary registry entry for ${key} from its verified completion record: ${completion}`);
    }
    const indexRoots = [primary];
    for (const [location, ...attributes] of linked) {
      const worktree = location.slice('worktree '.length);
      const available = lstatSync(path.join(worktree, '.git'), { throwIfNoEntry: false });
      if (!available && attributes.some(field => field === 'locked' || field.startsWith('locked '))) {
        throw new Error(`Locked checkout is unavailable. Restore access to check for receipt pool recovery state: ${worktree}`);
      }
      const other = path.join(worktree, relative);
      for (const pathname of [other + '.lock', other + '.json']) {
        if (lstatSync(pathname, { throwIfNoEntry: false })) {
          throw new Error(`Linked checkout contains receipt pool recovery state. Reconcile it before deploying: ${pathname}`);
        }
      }
      const otherRegistry = path.join(worktree, registryFile);
      if (available) indexRoots.push(worktree);
      if (!existing && lstatSync(otherRegistry, { throwIfNoEntry: false })) {
        const source = readFileSync(otherRegistry, 'utf8');
        if (source.includes(`'${key}'`) || source.includes(JSON.stringify(key))) {
          throw new Error(`Linked checkout registry references ${key}. Reconcile its deployment in the primary checkout: ${otherRegistry}`);
        }
      }
    }
    if (!existing) {
      const search = `-G["']${key}["']`;
      for (const worktree of indexRoots) {
        if (runCheckoutGit(worktree, ['diff', '--cached', '--name-only', '--no-ext-diff', '--no-textconv', search, '--', registryFile]).trim()) {
          throw new Error(`Git index references ${key}. Reconcile the receipt pool registry in ${worktree} before deploying.`);
        }
      }
      const revision = runCheckoutGit(primary, ['log', '--all', '--reflog', '--full-history', '-m', '--root', '--no-renames',
        '--no-ext-diff', '--no-textconv', '--format=%H', '-n1', search, '--', registryFile]).trim();
      if (revision) throw new Error(`Git history references ${key} at ${revision}. Reconcile its deployment in the primary registry.`);
    }
    await deployReceiptPool(primary, spec, solanaCluster, journalPath, existing);
  } finally {
    release();
  }
}

async function deployReceiptPool(
  root: string,
  spec: ReceiptPoolSpec,
  solanaCluster: ReceiptPoolSolanaCluster,
  journalPath: string,
  existing: ReceiptPoolDeployment | undefined,
): Promise<void> {
  const rpcUrl =
    String(process.env.SOLANA_RPC_URL || '').trim() ||
    clusterApiUrl(solanaCluster);
  const connection = new Connection(rpcUrl, {
    commitment: 'confirmed',
  });
  assertReceiptPoolRpcGenesisHash({
    solanaCluster,
    genesisHash: await connection.getGenesisHash(),
  });
  await Promise.all([
    assertMetadataJson(spec),
    assertRequiredPrograms(connection),
  ]);
  const key = receiptPoolDeploymentKey(
    solanaCluster,
    spec.receiptPoolId,
  );
  const snapshot = readJournal(journalPath);
  const journal = snapshot?.value;
  if (journal && (journal.solanaCluster !== solanaCluster || journal.receiptPoolId !== spec.receiptPoolId)) {
    throw new Error(`Receipt pool journal identity mismatch: ${journalPath}`);
  }
  if (existing) {
    if (journal && (journal.collectionMint !== existing.collectionMint || journal.receiptsMerkleTree !== existing.receiptsMerkleTree)) {
      throw new Error(`Receipt pool journal conflicts with the registered deployment: ${journalPath}`);
    }
    await completeReceiptPoolJournal({
      root, deployment: existing,
      journalPath,
      finalize: () =>
        validateReceiptPoolDeployment({
          connection,
          deployment: existing,
          spec,
          solanaCluster,
          commitment: RECEIPT_POOL_FINALIZED_COMMITMENT,
        }),
    });
    console.log(`Receipt pool is already deployed and valid: ${key}`);
    return;
  }
  if (journal) {
    const collectionMint = new PublicKey(journal.collectionMint);
    const receiptsMerkleTree = new PublicKey(
      journal.receiptsMerkleTree,
    );
    const currentBlockHeight = await connection.getBlockHeight(
      RECEIPT_POOL_FINALIZED_COMMITMENT,
    );
    const [collectionInfo, treeInfo] =
      await connection.getMultipleAccountsInfo(
        [collectionMint, receiptsMerkleTree],
        { commitment: RECEIPT_POOL_FINALIZED_COMMITMENT },
      );
    const retryState = classifyReceiptPoolJournalRetry({
      collectionExists: Boolean(collectionInfo),
      treeExists: Boolean(treeInfo),
      currentBlockHeight,
      lastValidBlockHeight: journal.lastValidBlockHeight,
    });
    if (retryState === 'partial') {
      throw new Error(
        `Receipt pool journal has a partial on-chain deployment: ${journalPath}`,
      );
    }
    if (retryState === 'recover' && collectionInfo && treeInfo) {
      const deployment = receiptPoolDeploymentFromSpec({
        spec,
        solanaCluster,
        collectionMint,
        receiptsMerkleTree,
      });
      await completeReceiptPoolJournal({
        root, deployment,
        journalPath,
        finalize: () =>
          validateReceiptPoolDeployment({
            connection,
            deployment,
            spec,
            solanaCluster,
            commitment: RECEIPT_POOL_FINALIZED_COMMITMENT,
          }),
        commit: () => commitPoolDeployment({ root, deployment }),
      });
      console.log(`Recovered and registered receipt pool: ${key}`);
      return;
    }
    if (retryState === 'wait_for_expiry') {
      throw new Error(
        `Receipt pool transaction is still live through block height ${journal.lastValidBlockHeight}; current height is ${currentBlockHeight}. Wait for expiry before regenerating addresses: ${journalPath}`,
      );
    }
  }

  console.log('Enter the receipt pool authority private key.');
  const payer = parsePrivateKeyInput(
    await promptMaskedInput('receipt pool authority private key: '),
  );
  const authority = new PublicKey(spec.authority);
  if (!payer.publicKey.equals(authority)) {
    throw new Error(
      `Receipt pool authority mismatch: expected ${authority.toBase58()}, got ${payer.publicKey.toBase58()}`,
    );
  }
  const collection = Keypair.generate();
  const merkleTree = Keypair.generate();
  const treeSpace = getConcurrentMerkleTreeAccountSize(
    spec.receiptsTree.maxDepth,
    spec.receiptsTree.maxBufferSize,
    spec.receiptsTree.canopyDepth,
  );
  const treeRent = await connection.getMinimumBalanceForRentExemption(
    treeSpace,
    'confirmed',
  );
  const createCollection = buildCreateMplCoreCollectionV2Ix({
    collection: collection.publicKey,
    updateAuthority: payer.publicKey,
    updateDelegates: [payer.publicKey],
    payer: payer.publicKey,
    systemProgram: SystemProgram.programId,
    name: spec.collectionName,
    uri: spec.collectionMetadataUri,
    royaltiesBps: spec.royaltiesBasisPoints,
    royaltiesRecipient: new PublicKey(spec.royaltiesRecipient),
    royaltiesAuthority: null,
  });
  const createTreeAccount = SystemProgram.createAccount({
    fromPubkey: payer.publicKey,
    newAccountPubkey: merkleTree.publicKey,
    lamports: treeRent,
    space: treeSpace,
    programId: new PublicKey(MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS),
  });
  const createTreeConfig = buildCreateBubblegumTreeConfigV2Ix({
    merkleTree: merkleTree.publicKey,
    payer: payer.publicKey,
    treeCreator: payer.publicKey,
    maxDepth: spec.receiptsTree.maxDepth,
    maxBufferSize: spec.receiptsTree.maxBufferSize,
    isPublic: null,
  });
  const transaction = new Transaction().add(
    createCollection,
    createTreeAccount,
    createTreeConfig,
  );
  transaction.feePayer = payer.publicKey;
  const latestBlockhash =
    await connection.getLatestBlockhash('confirmed');
  transaction.recentBlockhash = latestBlockhash.blockhash;
  const message = new TransactionMessage({
    payerKey: payer.publicKey,
    recentBlockhash: latestBlockhash.blockhash,
    instructions: transaction.instructions,
  }).compileToV0Message();
  const signedTransaction = new VersionedTransaction(message);
  signedTransaction.sign([payer, collection, merkleTree]);
  const transactionSignature = bs58.encode(
    signedTransaction.signatures[0],
  );
  const simulation = await connection.simulateTransaction(
    signedTransaction,
    {
      commitment: 'confirmed',
      sigVerify: true,
      accounts: {
        encoding: 'base64',
        addresses: [payer.publicKey.toBase58()],
      },
    },
  );
  if (simulation.value.err) {
    throw new Error(
      `Receipt pool simulation failed: ${JSON.stringify(simulation.value.err)}\n${simulation.value.logs?.join('\n') || ''}`,
    );
  }
  const fee =
    (
      await connection.getFeeForMessage(
        message,
        'confirmed',
      )
    ).value ?? 0;
  const payerBalance = await connection.getBalance(
    payer.publicKey,
    'confirmed',
  );
  const simulatedPayerBalance =
    simulation.value.accounts?.[0]?.lamports;
  const totalSpendEstimate =
    simulatedPayerBalance == null
      ? null
      : Math.max(0, payerBalance - simulatedPayerBalance);

  console.log('');
  console.log(`cluster: ${solanaCluster}`);
  console.log(`rpc: ${rpcUrl}`);
  console.log(`payer: ${payer.publicKey.toBase58()}`);
  console.log(`collection: ${collection.publicKey.toBase58()}`);
  console.log(`receipt tree: ${merkleTree.publicKey.toBase58()}`);
  console.log(`tree rent: ${treeRent} lamports`);
  console.log(`transaction fee estimate: ${fee} lamports`);
  if (totalSpendEstimate != null) {
    console.log(
      `total simulated payer spend: ${totalSpendEstimate} lamports`,
    );
  }
  if (!(await promptYConfirmation('Send this transaction? Type y: '))) {
    throw new Error('Cancelled');
  }

  writeDurableJsonJournal({
    filePath: journalPath,
    expectedSource: snapshot?.source,
    changedMessage: `Receipt pool deployment journal changed: ${journalPath}`,
    verificationMessage: `Could not verify receipt pool deployment journal: ${journalPath}`,
    value: {
      version: 1,
      solanaCluster,
      receiptPoolId: spec.receiptPoolId,
      collectionMint: collection.publicKey.toBase58(),
      receiptsMerkleTree: merkleTree.publicKey.toBase58(),
      blockhash: latestBlockhash.blockhash,
      lastValidBlockHeight: latestBlockhash.lastValidBlockHeight,
      transactionSignature,
      createdAt: new Date().toISOString(),
    } satisfies ReceiptPoolDeployJournal,
  });
  const signature = await connection.sendRawTransaction(
    signedTransaction.serialize(),
    {
      skipPreflight: true,
      maxRetries: 3,
    },
  );
  if (signature !== transactionSignature) {
    throw new Error(
      `RPC returned unexpected transaction signature ${signature}`,
    );
  }
  const deployment = receiptPoolDeploymentFromSpec({
    spec,
    solanaCluster,
    collectionMint: collection.publicKey,
    receiptsMerkleTree: merkleTree.publicKey,
  });
  await completeReceiptPoolJournal({
    root, deployment,
    journalPath,
    finalize: async () => {
      const confirmation = await connection.confirmTransaction(
        {
          signature,
          blockhash: latestBlockhash.blockhash,
          lastValidBlockHeight: latestBlockhash.lastValidBlockHeight,
        },
        RECEIPT_POOL_FINALIZED_COMMITMENT,
      );
      if (confirmation.value.err) {
        throw new Error(
          `Receipt pool transaction failed: ${JSON.stringify(confirmation.value.err)}`,
        );
      }
      await validateReceiptPoolDeployment({
        connection,
        deployment,
        spec,
        solanaCluster,
        commitment: RECEIPT_POOL_FINALIZED_COMMITMENT,
      });
    },
    commit: () => commitPoolDeployment({ root, deployment }),
  });
  console.log(`Receipt pool deployed: ${signature}`);
  console.log(`Registry key: ${key}`);
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  return Boolean(
    entry && path.resolve(entry) === fileURLToPath(import.meta.url),
  );
}

if (isDirectRun()) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
