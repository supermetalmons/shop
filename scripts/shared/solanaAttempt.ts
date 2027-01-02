import { SolanaJSONRPCError, SolanaJSONRPCErrorCode, type Connection, type PublicKey } from '@solana/web3.js';

function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export async function currentFinalizedSlot(connection: Connection) {
  const { absoluteSlot } = await connection.getEpochInfo('finalized');
  if (!integer(absoluteSlot)) throw new Error('RPC returned an invalid finalized slot.');
  return absoluteSlot;
}

export async function readFinalizedAccounts(connection: Connection, keys: PublicKey[], minContextSlot: number) {
  const { context, value } = await connection.getMultipleAccountsInfoAndContext(keys, { commitment: 'finalized', minContextSlot });
  if (!integer(minContextSlot) || !integer(context.slot) || context.slot < minContextSlot) {
    throw new Error('RPC returned stale finalized deployment state.');
  }
  if (!keys.length || !Array.isArray(value) || value.length !== keys.length || keys.some((_, index) => value[index] === undefined)) {
    throw new Error('RPC returned incomplete finalized deployment state.');
  }
  return { slot: context.slot, accounts: value };
}

export async function recoverAccountCreation(connection: Connection, keys: PublicKey[], label: string,
  journal: { transactionSignature: string; blockhash: string; lastValidBlockHeight: number }) {
  const read = async (minimum: number) => {
    const state = await readFinalizedAccounts(connection, keys, minimum);
    const present = state.accounts.filter(account => account !== null).length;
    if (present && present !== keys.length) throw new Error(`Partial ${label} deployment. Preserve the journal.`);
    return { ...state, ready: present === keys.length };
  };
  const initial = await read(await currentFinalizedSlot(connection));
  const outcome = await inspectFinalizedAttempt(connection, { ...journal, signature: journal.transactionSignature },
    read, initial, state => state.ready, label, { allowUnavailableHistory: true, allowLegacyStatus: true });
  if (outcome.status === 'pending') throw new Error(`Previous ${label} transaction is unresolved. Wait for finalization or expiry.`);
  if (outcome.status === 'failed' && outcome.state.ready) throw new Error(`Failed ${label} transaction has conflicting finalized accounts.`);
  return outcome.state.ready ? outcome.state : null;
}

export async function inspectFinalizedAttempt<T extends { slot: number }>(
  connection: Pick<Connection, 'getSignatureStatuses' | 'getEpochInfo' | 'isBlockhashValid'>,
  attempt: { signature: string; blockhash: string; lastValidBlockHeight: number },
  readState: (minimumSlot: number) => Promise<T>,
  initial: T,
  ready: (state: T) => boolean,
  label: string,
  options: { allowUnavailableHistory?: boolean; allowLegacyStatus?: boolean } = {},
): Promise<{ status: 'pending' | 'failed' | 'finalized' | 'expired' | 'state-verified'; state: T; slot: number }> {
  if (!integer(initial.slot) || !integer(attempt.lastValidBlockHeight)) throw new Error(`Invalid ${label} attempt slot or height.`);
  const signatureStatus = async (minimumSlot: number, stateVerified = false) => {
    let result;
    try {
      result = await connection.getSignatureStatuses([attempt.signature], { searchTransactionHistory: true });
    } catch (error) {
      if (stateVerified && options.allowUnavailableHistory && error instanceof SolanaJSONRPCError &&
        error.code === SolanaJSONRPCErrorCode.JSON_RPC_SERVER_ERROR_TRANSACTION_HISTORY_NOT_AVAILABLE) return null;
      throw error;
    }
    if (!integer(result.context.slot) || result.context.slot < minimumSlot || result.value.length !== 1) {
      throw new Error(`${label} signature history is stale or incomplete; the saved attempt is retained.`);
    }
    const status = result.value[0];
    const legacy = stateVerified && options.allowLegacyStatus && status?.err === null && status.confirmationStatus === undefined &&
      status.slot <= minimumSlot && (status.confirmations === null || integer(status.confirmations));
    if (status !== null && (!status || !integer(status.slot) || status.slot > result.context.slot || status.err === undefined ||
      !legacy && !['processed', 'confirmed', 'finalized'].includes(String(status.confirmationStatus)))) {
      throw new Error(`${label} signature history is invalid; the saved attempt is retained.`);
    }
    return status;
  };
  const finalized = async (status: NonNullable<Awaited<ReturnType<typeof signatureStatus>>>, minimumSlot: number) => {
    const state = await readState(Math.max(status.slot, minimumSlot));
    if (!status.err && !ready(state)) throw new Error(`Finalized ${label} is missing its expected state.`);
    return { status: status.err ? 'failed' as const : 'finalized' as const, state, slot: status.slot };
  };
  const initialReady = ready(initial);
  const first = await signatureStatus(initial.slot, initialReady);
  if (first?.confirmationStatus === 'finalized') return finalized(first, initial.slot);
  if (initialReady) return { status: 'state-verified', state: initial, slot: initial.slot };
  if (first) return { status: 'pending', state: initial, slot: initial.slot };
  const epoch = await connection.getEpochInfo('finalized');
  if (!integer(epoch.absoluteSlot) || epoch.absoluteSlot < initial.slot || !integer(epoch.blockHeight)) {
    throw new Error(`Finalized ${label} expiry state is invalid; the saved attempt is retained.`);
  }
  const state = epoch.absoluteSlot === initial.slot ? initial : await readState(epoch.absoluteSlot);
  if (ready(state)) return { status: 'state-verified', state, slot: state.slot };
  if (epoch.blockHeight <= attempt.lastValidBlockHeight) return { status: 'pending', state, slot: state.slot };
  const valid = await connection.isBlockhashValid(attempt.blockhash, { commitment: 'finalized', minContextSlot: state.slot });
  if (!integer(valid.context.slot) || valid.context.slot < state.slot || typeof valid.value !== 'boolean') {
    throw new Error(`${label} blockhash verification is stale; the saved attempt is retained.`);
  }
  if (valid.value) return { status: 'pending', state, slot: state.slot };
  const second = await signatureStatus(valid.context.slot);
  if (second?.confirmationStatus === 'finalized') return finalized(second, valid.context.slot);
  if (second) return { status: 'pending', state, slot: state.slot };
  const absent = await readState(valid.context.slot);
  return { status: ready(absent) ? 'state-verified' : 'expired', state: absent, slot: absent.slot };
}
