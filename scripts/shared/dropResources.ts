import { isDeepStrictEqual } from 'node:util';
import {
  AddressLookupTableAccount, AddressLookupTableProgram, ComputeBudgetProgram, Keypair, PublicKey,
  SystemProgram, Transaction, type AccountInfo, type Connection, type TransactionInstruction,
} from '@solana/web3.js';
import type { ReceiptPoolDeployment } from '../../shared/deploymentRegistry.ts';
import {
  BUBBLEGUM_PROGRAM_ADDRESS, MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS, MPL_CORE_CPI_SIGNER_ADDRESS,
  MPL_CORE_PROGRAM_ADDRESS, MPL_NOOP_PROGRAM_ADDRESS, SPL_NOOP_PROGRAM_ADDRESS,
} from '../../shared/solanaProgramAddresses.ts';
import type { DropJournal } from './dropDeploymentJournal.ts';
import {
  assertMplCoreCollectionHasUpdateDelegates, buildAddMplCoreCollectionRoyaltiesV1Ix,
  buildCreateMplCoreCollectionV2Ix, buildUpdateMplCoreCollectionRoyaltiesV1Ix,
  decodeMplCoreCollectionBase, decodeMplCoreCollectionRoyalties, MPL_CORE_BASE_PLUGIN_AUTHORITY_UPDATE_AUTHORITY,
  readMplCoreCollectionPluginRecords, type MplCoreRoyaltyCreator,
} from './mplCoreCollection.ts';
import { uniquePubkeys } from './solanaInstructionData.ts';
import {
  bubblegumTreeConfigPda, buildCreateBubblegumTreeConfigV2Ix, checkedReceiptTreeSpace, decodeReceiptTreeState, verifyReceiptPoolAccounts,
} from './receiptTree.ts';
import { retryRpcRead } from './solanaRpcRead.ts';

type Tree = { maxDepth: number; maxBufferSize: number; canopyDepth: number };
type Royalties = { royaltiesBps: number; royaltiesCreators: MplCoreRoyaltyCreator[] };
const compression = new PublicKey(MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS);

function royaltiesMatch(data: Buffer, expected: Royalties) {
  const royalties = decodeMplCoreCollectionRoyalties(data);
  return royalties?.basisPoints === expected.royaltiesBps && royalties.ruleSetKind === 0 &&
    royalties.creators.length === expected.royaltiesCreators.length && royalties.creators.every((creator, i) =>
      creator.address.equals(expected.royaltiesCreators[i].address) && creator.percentage === expected.royaltiesCreators[i].percentage);
}

export function verifyDedicatedTree(merkle: AccountInfo<Buffer>, config: AccountInfo<Buffer>, address: PublicKey,
  authority: PublicKey, tree: Tree) {
  const space = checkedReceiptTreeSpace(tree);
  if (merkle.executable || config.executable || !merkle.owner.equals(compression) ||
    config.owner.toBase58() !== BUBBLEGUM_PROGRAM_ADDRESS || merkle.data.length !== space) {
    throw new Error('Receipt tree account owner or allocated size differs from the deployment plan.');
  }
  const state = decodeReceiptTreeState({ merkleTreeData: merkle.data, treeConfigData: config.data });
  if (state.maxDepth !== tree.maxDepth || state.maxBufferSize !== tree.maxBufferSize || state.version !== 1 ||
    !state.authority.equals(bubblegumTreeConfigPda(address)) || !state.creator.equals(authority) ||
    !state.delegate.equals(authority) || state.totalCapacity !== 2 ** tree.maxDepth || state.numMinted !== 0 || state.isPublic) {
    throw new Error('Receipt tree must be private, unused, and controlled by the collection authority.');
  }
}

export function verifyDeliveryTable(account: AccountInfo<Buffer>, authority: PublicKey, required: PublicKey[]) {
  if (account.executable || !account.owner.equals(AddressLookupTableProgram.programId)) throw new Error('Wrong lookup-table account owner.');
  const table = AddressLookupTableAccount.deserialize(account.data);
  if (!table.authority?.equals(authority) || table.deactivationSlot !== 0xffff_ffff_ffff_ffffn ||
    !isDeepStrictEqual(table.addresses.map(value => value.toBase58()), required.map(value => value.toBase58()))) {
    throw new Error('Lookup table authority or addresses do not match the deployment plan.');
  }
}

export function deliveryLookupAddresses({ programId, configPda, treasury, collection, merkle }: {
  programId: PublicKey; configPda: PublicKey; treasury: PublicKey; collection: PublicKey; merkle: PublicKey;
}) {
  return uniquePubkeys([
    programId, configPda, treasury, collection, new PublicKey(MPL_CORE_PROGRAM_ADDRESS),
    SystemProgram.programId, ComputeBudgetProgram.programId, new PublicKey(SPL_NOOP_PROGRAM_ADDRESS),
    new PublicKey(MPL_NOOP_PROGRAM_ADDRESS), compression, new PublicKey(BUBBLEGUM_PROGRAM_ADDRESS),
    new PublicKey(MPL_CORE_CPI_SIGNER_ADDRESS), merkle, bubblegumTreeConfigPda(merkle),
  ]);
}

export async function planDropResources(journal: DropJournal, existingCollection: string | null,
  pool: { deployment: ReceiptPoolDeployment; checkCapacity(numMinted: number): void } | undefined, royalties: Royalties) {
  await journal.recover(data => royaltiesMatch(data, royalties));
  const resolve = (step: 'collection' | 'receipt-tree', fixed: string | null) => {
    const saved = journal.candidate(step);
    if (fixed && saved) throw new Error(`Unexpected ${step} creation for a fixed resource.`);
    const key = fixed ?? saved?.resources[0];
    if (key) return { address: new PublicKey(key), signer: undefined };
    const signer = Keypair.generate();
    return { address: signer.publicKey, signer };
  };
  const collection = resolve('collection', existingCollection);
  const tree = resolve('receipt-tree', pool?.deployment.receiptsMerkleTree ?? null);
  const keys = [collection.address, tree.address, bubblegumTreeConfigPda(tree.address)];
  const verifyPool = pool && ((accounts: (AccountInfo<Buffer> | null)[]) => {
    const { numMinted } = verifyReceiptPoolAccounts(pool.deployment, accounts);
    pool.checkCapacity(numMinted);
    return numMinted;
  });
  return {
    collection, tree, keys, existingCollection: Boolean(existingCollection), royalties, verifyPool,
    readPoolMinted: verifyPool && (async () => verifyPool(await journal.readAccounts(keys))),
  };
}

type CollectionPlan = {
  journal: DropJournal; resources: Awaited<ReturnType<typeof planDropResources>>;
  configPda: PublicKey; payer: PublicKey; collectionMetadata: { name: string; uri: string };
};

function collectionStep(plan: CollectionPlan, core: AccountInfo<Buffer> | null) {
  const { journal, resources, payer, configPda, collectionMetadata } = plan;
  const { collection: { address: collection }, royalties } = resources;
  const created = journal.candidate('collection');
  const updated = journal.candidate('royalties');
  if (updated && updated.resources[0] !== collection.toBase58()) throw new Error('Journal royalty collection changed.');
  if (!core) {
    if (created || resources.existingCollection) throw new Error('Missing finalized collection.');
    const instruction = buildCreateMplCoreCollectionV2Ix({
      collection, updateAuthority: payer, updateDelegates: uniquePubkeys([configPda, payer]), payer,
      systemProgram: SystemProgram.programId, ...collectionMetadata, ...royalties,
    });
    return { step: 'collection' as const, instruction, delegated: true };
  }
  if (!resources.existingCollection && !created) throw new Error('New collection address already occupied.');
  if (core.executable || core.owner.toBase58() !== MPL_CORE_PROGRAM_ADDRESS) throw new Error('Wrong core collection owner.');
  const base = decodeMplCoreCollectionBase(core.data);
  if (!base.updateAuthority.equals(payer) || (created && (base.name !== collectionMetadata.name || base.uri !== collectionMetadata.uri))) {
    throw new Error('Core collection authority or metadata differs from the deployment plan.');
  }
  const plugins = readMplCoreCollectionPluginRecords(core.data);
  if (!plugins?.some(plugin => plugin.pluginType === 15)) {
    throw new Error('Core collection is missing BubblegumV2 for receipt issuance.');
  }
  const { delegates } = assertMplCoreCollectionHasUpdateDelegates({ data: core.data, collection, requiredDelegates: [payer] });
  const delegated = delegates.some(key => key.equals(configPda));
  if (royaltiesMatch(core.data, royalties)) return { delegated };
  if (created || updated || journal.candidate('initialize') || journal.candidate('receipt-tree')) {
    throw new Error('Finalized collection royalties differ from the deployment plan.');
  }
  const current = decodeMplCoreCollectionRoyalties(core.data);
  if (!current && plugins.some(plugin => plugin.pluginType === 0)) throw new Error('Cannot decode existing collection royalties.');
  if (current && current.authorityKind !== MPL_CORE_BASE_PLUGIN_AUTHORITY_UPDATE_AUTHORITY &&
      !current.authorityAddress?.equals(payer)) {
    throw new Error(current.authorityKind === 0
      ? 'Collection royalties are immutable and differ from the deployment plan.'
      : 'The deployer lacks authority to update collection royalties.');
  }
  const build = current ? buildUpdateMplCoreCollectionRoyaltiesV1Ix : buildAddMplCoreCollectionRoyaltiesV1Ix;
  return { step: 'royalties' as const, instruction: build({ collection, payer, authority: payer, ...royalties }), delegated };
}

export async function preflightDropCollection(plan: CollectionPlan) {
  if (plan.resources.readPoolMinted) {
    await plan.resources.readPoolMinted();
    return { delegated: true };
  }
  const [core] = await plan.journal.readAccounts([plan.resources.collection.address]);
  const { instruction, delegated } = collectionStep(plan, core);
  if (instruction) {
    const tx = new Transaction({ feePayer: plan.payer, recentBlockhash: PublicKey.default.toBase58() }).add(instruction);
    tx.serialize({ requireAllSignatures: false, verifySignatures: false });
  }
  return { delegated };
}

export async function deployDropResources(args: CollectionPlan & {
  connection: Connection; programId: PublicKey; treasury: PublicKey; tree: Tree; existingConfig: boolean;
  initialize: TransactionInstruction; validateConfig(data: Buffer): void; saveProof(): void;
}) {
  const { journal, connection, resources, programId, configPda, treasury, payer, tree } = args;
  const { keys: [collection, merkle, treeConfig], verifyPool } = resources;
  const space = verifyPool ? 0 : checkedReceiptTreeSpace(tree);
  const required = deliveryLookupAddresses({ programId, configPda, treasury, collection, merkle });
  const lookup = (recentSlot: number) => AddressLookupTableProgram.createLookupTable({ payer, authority: payer, recentSlot });
  const inspect = () => {
    const savedTable = journal.candidate('lookup-table');
    const table = savedTable && lookup(savedTable.recentSlot!)[1];
    const keys = [configPda, ...resources.keys, ...(table ? [table] : [])];
    return journal.verifyResources(keys, accounts => {
      const [config, core, treeAccount, bubblegum] = accounts;
      const savedConfig = journal.candidate('initialize');
      if (savedConfig && savedConfig.resources[0] !== configPda.toBase58()) throw new Error('Journal config address changed.');
      const initialized = args.existingConfig || !!savedConfig;
      if (!!config !== initialized || (config && (!config.owner.equals(programId) || config.executable))) {
        throw new Error('Box minter config availability or owner changed. Preserve the journal.');
      }
      if (config) args.validateConfig(config.data);
      const action = verifyPool ? undefined : collectionStep(args, core);
      if (action && !action.delegated) throw new Error(`Core collection is missing required delegate ${configPda.toBase58()}.`);
      if (verifyPool) {
        verifyPool([core, treeAccount, bubblegum]);
      } else {
        if (config && !core) throw new Error('Missing finalized collection.');
        const savedTree = journal.candidate('receipt-tree');
        if (savedTree) {
          if (!treeAccount || !bubblegum || savedTree.resources[1] !== treeConfig.toBase58() || !config) {
            throw new Error('Missing or inconsistent finalized receipt tree.');
          }
          verifyDedicatedTree(treeAccount, bubblegum, merkle, payer, tree);
        } else if (treeAccount || bubblegum) throw new Error('New receipt tree address already occupied.');
      }
      if (savedTable && table) {
        const account = accounts.at(-1);
        if (table.toBase58() !== savedTable.resources[0] || !config || !account || !treeAccount) {
          throw new Error('Missing or inconsistent finalized lookup table.');
        }
        verifyDeliveryTable(account, payer, required);
      }
      return { config, action, table };
    });
  };

  let state = await inspect();
  if (state.action?.instruction) {
    await journal.send(state.action.step, [collection], [state.action.instruction], resources.collection.signer);
    state = await inspect();
  }
  args.saveProof();
  if (!state.config) {
    await journal.send('initialize', [configPda], [args.initialize]);
    state = await inspect();
  }
  if (!verifyPool && !journal.verified('receipt-tree')) {
    const lamports = await retryRpcRead('receipt tree rent', () => connection.getMinimumBalanceForRentExemption(space, 'finalized'));
    await journal.send('receipt-tree', [merkle, treeConfig], [
      SystemProgram.createAccount({ fromPubkey: payer, newAccountPubkey: merkle, lamports, space, programId: compression }),
      buildCreateBubblegumTreeConfigV2Ix({ merkleTree: merkle, payer, treeCreator: payer, maxDepth: tree.maxDepth, maxBufferSize: tree.maxBufferSize }),
    ], resources.tree.signer);
    state = await inspect();
  }
  if (!state.table) {
    const recentSlot = await retryRpcRead('delivery lookup slot', () =>
      connection.getSlot({ commitment: 'finalized', minContextSlot: journal.minimumSlot }));
    if (!Number.isSafeInteger(recentSlot) || recentSlot < journal.minimumSlot) throw new Error('Stale delivery lookup slot.');
    const [create, table] = lookup(recentSlot);
    const [occupied, ...pool] = await journal.readAccounts(verifyPool ? [table, ...resources.keys] : [table], recentSlot);
    if (occupied) throw new Error('Lookup table address already occupied. Retry with a later slot.');
    verifyPool?.(pool);
    const extend = AddressLookupTableProgram.extendLookupTable({ payer, authority: payer, lookupTable: table, addresses: required });
    await journal.send('lookup-table', [table], [create, extend], undefined, recentSlot);
    state = await inspect();
  }
  if (!state.table) throw new Error('Unverified delivery lookup table.');
  return state.table;
}
