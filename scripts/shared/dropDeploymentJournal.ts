import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { PublicKey, Transaction, type AccountInfo, type Connection, type Keypair, type TransactionInstruction } from '@solana/web3.js';
import bs58 from 'bs58';
import { z } from 'zod';
import { SOLANA_GENESIS_HASHES } from '../../shared/solanaGenesis.ts';
import { normalizeAndValidateDropId, normalizeDeploymentDropForRegistry, type DeploymentDropConfigSerialized } from './deploymentRegistry.ts';
import { writeDurableJsonJournal } from './durableJsonJournal.ts';
import { prepareOperationPath, resolveOperationPath } from './operationLocations.ts';
import { inspectFinalizedAttempt } from './solanaAttempt.ts';
import { retryRpcRead } from './solanaRpcRead.ts';

const address = z.string().refine(value => {
  try { return new PublicKey(value).toBase58() === value; } catch { return false; }
});
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const slot = z.int().nonnegative();
const planSchema = z.strictObject({
  dropId: z.string(), cluster: z.enum(['devnet', 'mainnet-beta', 'testnet']), genesis: address,
  authority: address, programId: address, reuseProgram: z.boolean(), recipeSha256: hash,
  existingCollection: address.nullable(), pooledTree: address.nullable(),
});
const attemptSchema = z.strictObject({
  step: z.enum(['collection', 'royalties', 'initialize', 'receipt-tree', 'lookup-table']),
  resources: z.array(address).nonempty(), recentSlot: slot.optional(),
  signature: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/), blockhash: address, lastValidBlockHeight: slot,
  status: z.enum(['signed', 'finalized', 'state-verified', 'expired', 'failed']), finalizedSlot: slot.optional(),
});
const journalSchema = z.strictObject({
  version: z.literal(1), plan: planSchema,
  program: z.strictObject({ sha256: hash, bytes: z.int().positive(), finalizedSlot: slot.optional() }).optional(),
  attempts: z.array(attemptSchema),
  registration: z.strictObject({ sha256: hash, complete: z.boolean() }).optional(),
});

type Plan = z.infer<typeof planSchema>;
type Journal = z.infer<typeof journalSchema>;
type Attempt = z.infer<typeof attemptSchema>;
type Step = Attempt['step'];

export function deploymentDigest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function registrationDigest(drop: DeploymentDropConfigSerialized) {
  const normalized = normalizeDeploymentDropForRegistry(drop);
  if (!normalized) throw new Error('Invalid deployment registration.');
  return deploymentDigest(normalized);
}

function validate(data: Journal, dropId: string) {
  const { plan, attempts } = data;
  const expected = plan.cluster === 'testnet' ? undefined : SOLANA_GENESIS_HASHES[plan.cluster];
  if (plan.dropId !== dropId || (expected ? plan.genesis !== expected : Object.values(SOLANA_GENESIS_HASHES).some(value => value === plan.genesis))) {
    throw new Error('Deployment journal drop or network mismatch.');
  }
  const done = new Set<Step>();
  for (const entry of attempts) {
    if (done.has(entry.step) || (entry.step === 'lookup-table') !== (entry.recentSlot !== undefined) ||
      entry.resources.length !== (entry.step === 'receipt-tree' ? 2 : 1) ||
      (entry.status === 'signed') !== (entry.finalizedSlot === undefined) ||
      (entry.status === 'signed' && entry !== attempts.at(-1))) throw new Error('Invalid deployment attempt sequence.');
    if (entry.status === 'finalized' || entry.status === 'state-verified') done.add(entry.step);
  }
  if ((plan.reuseProgram && data.program) || (attempts.length && !plan.reuseProgram && data.program?.finalizedSlot === undefined) ||
    (data.registration && (!done.has('lookup-table') || attempts.at(-1)?.status === 'signed'))) {
    throw new Error('Incomplete deployment journal.');
  }
}

export function openDropJournal(root: string, dropId: string) {
  const relative = `drop-deployments/${normalizeAndValidateDropId(dropId, 'dropId')}.json`;
  const filePath = resolveOperationPath(root, relative);
  const read = () => {
    if (resolveOperationPath(root, relative) !== filePath) throw new Error('Deployment journal moved during use.');
    const stat = lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (!stat.isFile() || stat.mode & 0o077) throw new Error('Expected a private deployment journal.');
    return readFileSync(filePath, 'utf8');
  };
  let source = read();
  let data: Journal | undefined;
  if (source !== undefined) {
    const { journal, sha256 } = JSON.parse(source);
    if (sha256 !== deploymentDigest(journal)) throw new Error('Deployment journal checksum mismatch. Preserve it for recovery.');
    data = journalSchema.parse(journal);
    validate(data, dropId);
  }
  const assertCurrent = () => {
    if (source !== read()) throw new Error('Deployment journal changed during use. Preserve it and retry.');
  };
  const persist = (journal: Journal) => {
    assertCurrent();
    validate(journalSchema.parse(journal), dropId);
    prepareOperationPath(root, filePath);
    source = writeDurableJsonJournal({
      filePath, expectedSource: source, value: { journal, sha256: deploymentDigest(journal) },
      changedMessage: 'Deployment journal changed before commit.',
      verificationMessage: 'Could not verify the deployment journal.',
    });
    data = journal;
  };

  function complete(drop: DeploymentDropConfigSerialized, ensureDiscountProof: () => void) {
    assertCurrent();
    if (!data?.registration || data.registration.sha256 !== registrationDigest(drop)) {
      throw new Error('Registered drop conflicts with the prepared deployment. Preserve the journal.');
    }
    if (data.registration.complete) return;
    ensureDiscountProof();
    persist({ ...data, registration: { ...data.registration, complete: true } });
  }

  function start(plan: Plan, connection: Connection, payer: Keypair, checkInputs?: () => void) {
    assertCurrent();
    if (data?.registration?.complete) throw new Error('This deployment already completed. Reconcile the registry before proceeding.');
    if (plan.authority !== payer.publicKey.toBase58() || (data && !isDeepStrictEqual(data.plan, plan))) {
      throw new Error(`Deployment plan, authority or network changed. Preserve the original journal: ${filePath}`);
    }
    const journal: Journal = data ?? { version: 1, plan, attempts: [] };
    validate(journalSchema.parse(journal), dropId);
    let minimumSlot = Math.max(journal.program?.finalizedSlot ?? 0, ...journal.attempts.map(item => item.finalizedSlot ?? 0));
    const verified = (step: Step) => journal.attempts.find(entry => entry.step === step &&
      (entry.status === 'finalized' || entry.status === 'state-verified'));
    const pending = () => journal.attempts.find(entry => entry.status === 'signed');
    let observed: { entry: Attempt; status: 'state-verified' | 'finalized' } | undefined;
    const candidate = (step: Step) => observed?.entry.step === step ? observed.entry : verified(step);
    async function verifyResources<T>(keys: PublicKey[], inspect: (accounts: (AccountInfo<Buffer> | null)[]) => T): Promise<T> {
      const expected = observed;
      const accounts = await readAccounts(keys);
      if (expected && !expected.entry.resources.every(address => keys.some(key => key.toBase58() === address))) {
        throw new Error('Verification omitted a pending deployment resource.');
      }
      const result = await inspect(accounts);
      if (expected) {
        if (expected !== observed || expected.entry !== pending()) throw new Error('Deployment attempt changed during verification.');
        const confirmed = { ...expected.entry, status: expected.status, finalizedSlot: minimumSlot };
        const attempts = journal.attempts.map(entry => entry === expected.entry ? confirmed : entry);
        persist({ ...journal, attempts });
        journal.attempts = attempts;
        observed = undefined;
      }
      return result;
    }
    const readAccounts = async (keys: PublicKey[], slot = minimumSlot) => {
      const minimum = Math.max(minimumSlot, slot);
      const result = await retryRpcRead('read finalized drop resources', () => connection.getMultipleAccountsInfoAndContext(keys, {
        commitment: 'finalized', minContextSlot: minimum,
      }));
      if (!Number.isSafeInteger(result.context.slot) || result.context.slot < minimum || result.value.length !== keys.length) {
        throw new Error('Stale or incomplete finalized deployment state.');
      }
      minimumSlot = Math.max(minimumSlot, result.context.slot);
      return result.value;
    };
    async function recover(royaltiesMatch: (data: Buffer) => boolean) {
      assertCurrent();
      if (observed) throw new Error('Verify the pending deployment resources before continuing.');
      const last = journal.attempts.at(-1);
      // Older journals could record a table by presence alone, before checking its contents.
      const unregisteredTable = !journal.registration && last?.step === 'lookup-table' && last.status === 'state-verified';
      const entry = unregisteredTable ? last : pending();
      if (!entry) return;
      const readState = async (minimum: number) => {
        const accounts = await readAccounts(entry.resources.map(key => new PublicKey(key)), minimum);
        if (accounts.some(Boolean) && accounts.some(account => !account)) {
          throw new Error(`Partially initialized ${entry.step}. Preserve the journal and inspect the accounts.`);
        }
        const present = !!accounts[0] && (entry.step !== 'royalties' || royaltiesMatch(accounts[0].data));
        return { slot: minimumSlot, present };
      };
      const initial = await readState(minimumSlot);
      if (unregisteredTable && initial.present) return;
      const outcome = await inspectFinalizedAttempt(connection, entry, readState, initial,
        state => state.present, entry.step);
      if (outcome.status === 'pending') {
        throw new Error(`Waiting for ${entry.step} transaction ${entry.signature} to finalize or expire. Rerun the same command later.`);
      }
      if (outcome.status === 'failed' && outcome.state.present) throw new Error('Failed transaction has conflicting finalized accounts.');
      if (outcome.status === 'state-verified' || outcome.status === 'finalized') {
        if (!unregisteredTable) observed = { entry, status: outcome.status };
        return;
      }
      entry.status = outcome.status;
      entry.finalizedSlot = outcome.state.slot;
      persist(journal);
    }
    async function send(step: Step, resources: PublicKey[], instructions: TransactionInstruction[], signer?: Keypair, recentSlot?: number) {
      if (verified(step) || pending() || journal.registration) throw new Error(`Cannot repeat or overlap ${step}.`);
      const latest = await retryRpcRead(`getLatestBlockhash(${step})`, () =>
        connection.getLatestBlockhash({ commitment: 'finalized', minContextSlot: minimumSlot }));
      checkInputs?.();
      const tx = new Transaction({ ...latest, feePayer: payer.publicKey }).add(...instructions);
      tx.sign(payer, ...(signer ? [signer] : []));
      const bytes = tx.serialize();
      const entry: Attempt = {
        step, resources: resources.map(key => key.toBase58()), recentSlot, ...latest,
        signature: bs58.encode(tx.signature!), status: 'signed',
      };
      if (journal.attempts.some(previous => previous.signature === entry.signature)) {
        throw new Error(`The RPC repeated a previous ${step} signature. Wait for a new blockhash and rerun.`);
      }
      journal.attempts.push(entry);
      persist(journal);
      console.log(`${step} · ${entry.signature} · ${entry.resources.join(', ')}`);
      const signature = await connection.sendRawTransaction(bytes, { skipPreflight: false, maxRetries: 3, minContextSlot: minimumSlot });
      if (entry.signature !== signature) throw new Error('RPC returned an unexpected signature. Preserve the deployment journal.');
      const confirmation = await connection.confirmTransaction({ signature, ...latest }, 'finalized');
      if (confirmation.value.err || !Number.isSafeInteger(confirmation.context.slot) || confirmation.context.slot < minimumSlot) {
        throw new Error(`Could not confirm ${step}. Rerun with the same journal: ${filePath}`);
      }
      minimumSlot = confirmation.context.slot;
      observed = { entry, status: 'finalized' };
    }
    return {
      recover, verified, candidate, verifyResources, send, readAccounts, assertCurrent,
      get minimumSlot() { return minimumSlot; },
      get program() { return journal.program; },
      reserveProgramIdentity() {
        if (data || plan.reuseProgram || !plan.existingCollection || plan.pooledTree) {
          throw new Error('Cannot reserve a fresh program for this deployment.');
        }
        checkInputs?.();
        persist(journal);
      },
      recordProgram(program: NonNullable<Journal['program']>) {
        journal.program = program;
        minimumSlot = Math.max(minimumSlot, program.finalizedSlot ?? 0);
        persist(journal);
      },
      prepareRegistration(drop: DeploymentDropConfigSerialized) {
        const sha256 = registrationDigest(drop);
        if (journal.registration && journal.registration.sha256 !== sha256) throw new Error('Prepared registration changed.');
        if (pending() || drop.dropId !== plan.dropId || drop.solanaCluster !== plan.cluster || drop.boxMinterProgramId !== plan.programId ||
          drop.collectionMint !== (plan.existingCollection ?? verified('collection')?.resources[0]) ||
          drop.receiptsMerkleTree !== (plan.pooledTree ?? verified('receipt-tree')?.resources[0]) ||
          drop.deliveryLookupTable !== verified('lookup-table')?.resources[0] ||
          (verified('initialize') && drop.boxMinterConfigPda !== verified('initialize')!.resources[0])) {
          throw new Error('Registry row differs from the funded deployment.');
        }
        checkInputs?.();
        journal.registration = { sha256, complete: false };
        persist(journal);
      },
    };
  }
  return { filePath, plan: data?.plan, registration: data?.registration, start, complete, assertCurrent };
}

export type DropJournal = ReturnType<ReturnType<typeof openDropJournal>['start']>;
