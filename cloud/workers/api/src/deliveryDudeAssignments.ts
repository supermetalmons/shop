import { isSignalCancellationError, sleepWithSignal } from './boundedRequest.js';
import { CommerceDudeAssignmentError, planCommerceDudeAssignments } from './commerceDudeAssignments.js';
import type { CommerceUnitOfWork } from './commerceRepository.js';
import { runCommerceTransaction, type CommerceRepositoryContext } from './commerceTransactions.js';
import { DeliveryReceiptError, mapProviderError } from './deliveryReceiptErrors.js';
import type { DeliveryRuntime } from './deliveryReceiptOnchain.js';

type DeliveryAssignmentRuntime = Pick<DeliveryRuntime, 'dropId' | 'itemsPerBox' | 'maxDudeId'> & {
  config: Pick<DeliveryRuntime['config'], 'dropFamily' | 'inventoryManifest'>;
};

const BOXES_PER_TRANSACTION = 32;

export async function runDeliveryAssignments<Result>(
  context: CommerceRepositoryContext,
  runtime: DeliveryAssignmentRuntime,
  boxAssetIds: readonly string[],
  randomInt: (maxExclusive: number) => number,
  apply: (
    transaction: CommerceUnitOfWork,
    plan: Awaited<ReturnType<typeof planCommerceDudeAssignments>>,
    offset: number,
  ) => Promise<Result[]>,
): Promise<Result[]> {
  context.signal.throwIfAborted();
  if (new Set(boxAssetIds).size !== boxAssetIds.length) {
    throw new DeliveryReceiptError('failed-precondition', 'Duplicate box assets in delivery.');
  }
  const results: Result[] = [];
  try {
    for (let offset = 0; offset < boxAssetIds.length; offset += BOXES_PER_TRANSACTION) {
      const batch = boxAssetIds.slice(offset, offset + BOXES_PER_TRANSACTION);
      const rows = await runCommerceTransaction(context, async transaction => {
        const plan = await planCommerceDudeAssignments(transaction, {
          ...context, randomInt,
          dropFamily: runtime.config.dropFamily,
          dropId: runtime.dropId,
          itemsPerBox: runtime.itemsPerBox,
          maxDudeId: runtime.maxDudeId,
          inventoryManifest: runtime.config.inventoryManifest,
        }, batch);
        const records = await apply(transaction, plan, offset);
        context.signal.throwIfAborted();
        return records;
      }, { sleep: milliseconds => sleepWithSignal(milliseconds, context.signal) });
      results.push(...rows);
    }
    return results;
  } catch (error) {
    if (isSignalCancellationError(context.signal, error)) throw context.signal.reason;
    if (error instanceof CommerceDudeAssignmentError) {
      throw new DeliveryReceiptError(
        error.code === 'invalid-stored-assignment' ? 'failed-precondition' : 'resource-exhausted',
        error.message,
        error.details,
      );
    }
    throw mapProviderError(error, 'Figure assignment is temporarily unavailable.');
  }
}

export function assignDudesForBoxes(
  context: CommerceRepositoryContext,
  runtime: DeliveryAssignmentRuntime,
  boxAssetIds: readonly string[],
  randomInt: (maxExclusive: number) => number,
): Promise<number[][]> {
  return runDeliveryAssignments(context, runtime, boxAssetIds, randomInt, async (_, plan) => {
    await plan.readSelected();
    await plan.stage();
    return plan.assignments.map(assignment => assignment.dudeIds);
  });
}
