import type { Connection } from '@solana/web3.js';

function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export async function inspectFinalizedAttempt<T extends { slot: number }>(
  connection: Pick<Connection, 'getSignatureStatuses' | 'getEpochInfo' | 'isBlockhashValid'>,
  attempt: { signature: string; blockhash: string; lastValidBlockHeight: number },
  readState: (minimumSlot: number) => Promise<T>,
  initial: T,
  ready: (state: T) => boolean,
  label: string,
): Promise<{ status: 'pending' | 'failed' | 'finalized' | 'expired' | 'state-verified'; state: T; slot: number }> {
  const signatureStatus = async (minimumSlot: number) => {
    const result = await connection.getSignatureStatuses([attempt.signature], { searchTransactionHistory: true });
    if (!integer(result.context.slot) || result.context.slot < minimumSlot || result.value.length !== 1) {
      throw new Error(`${label} signature history is stale or incomplete; the saved attempt is retained.`);
    }
    const status = result.value[0];
    if (status && (!integer(status.slot) || !['processed', 'confirmed', 'finalized'].includes(String(status.confirmationStatus)))) {
      throw new Error(`${label} signature history is invalid; the saved attempt is retained.`);
    }
    return status;
  };
  const finalized = async (status: NonNullable<Awaited<ReturnType<typeof signatureStatus>>>, minimumSlot: number) => {
    const state = await readState(Math.max(status.slot, minimumSlot));
    if (!status.err && !ready(state)) throw new Error(`Finalized ${label} is missing its expected state.`);
    return { status: status.err ? 'failed' as const : 'finalized' as const, state, slot: status.slot };
  };
  const first = await signatureStatus(initial.slot);
  if (first?.confirmationStatus === 'finalized') return finalized(first, initial.slot);
  if (ready(initial)) return { status: 'state-verified', state: initial, slot: initial.slot };
  if (first) return { status: 'pending', state: initial, slot: initial.slot };
  const epoch = await connection.getEpochInfo('finalized');
  if (!integer(epoch.absoluteSlot) || epoch.absoluteSlot < initial.slot || !integer(epoch.blockHeight)) {
    throw new Error(`Finalized ${label} expiry state is invalid; the saved attempt is retained.`);
  }
  const state = await readState(epoch.absoluteSlot);
  if (ready(state)) return { status: 'state-verified', state, slot: state.slot };
  const valid = await connection.isBlockhashValid(attempt.blockhash, { commitment: 'finalized', minContextSlot: epoch.absoluteSlot });
  if (!integer(valid.context.slot) || valid.context.slot < epoch.absoluteSlot || typeof valid.value !== 'boolean') {
    throw new Error(`${label} blockhash verification is stale; the saved attempt is retained.`);
  }
  if (valid.value || epoch.blockHeight <= attempt.lastValidBlockHeight) return { status: 'pending', state, slot: state.slot };
  const second = await signatureStatus(epoch.absoluteSlot);
  if (second?.confirmationStatus === 'finalized') return finalized(second, epoch.absoluteSlot);
  if (second) return { status: 'pending', state, slot: state.slot };
  const absent = await readState(epoch.absoluteSlot);
  return { status: ready(absent) ? 'state-verified' : 'expired', state: absent, slot: absent.slot };
}
