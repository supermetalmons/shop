import {
  DudeAssignmentPoolExhaustedError,
  type DudeAssignmentBucket,
} from '../../../../shared/assignDudesPicker.js';
import {
  CommerceWriteConflict,
  type CommerceDocumentKey,
  type CommerceDocumentRecord,
  type CommerceUnitOfWork,
  commerceFieldValue,
  commerceKeys,
} from './commerceRepository.js';
import {
  runCommerceTransaction,
  type CommerceRepositoryContext,
  type CommerceRetrySleep,
} from './commerceTransactions.js';
import type { CommerceInventoryConfig } from './commerceInventorySampling.js';

export type CommerceDudeAssignmentResult = {
  dudeIds: number[];
  outcome: 'created' | 'existing';
};

export class CommerceDudeAssignmentError extends Error {
  constructor(
    readonly code: 'invalid-stored-assignment' | 'pool-exhausted',
    message: string,
    readonly details: {
      boxAssetId: string;
      bucket?: DudeAssignmentBucket;
      candidatesChecked?: number;
      chosen?: readonly number[];
      poolLen?: number;
      required?: number;
      staleAssigned?: number;
    },
  ) {
    super(message);
    this.name = 'CommerceDudeAssignmentError';
  }
}

export function normalizeCommerceDudeIds(
  raw: unknown,
  itemsPerBox: number,
  maxDudeId: number,
  boxAssetId: string,
): number[] {
  const dudeIds = Array.isArray(raw)
    ? raw.map((value) => Math.floor(Number(value)))
    : [];
  if (
    dudeIds.length !== itemsPerBox ||
    dudeIds.some((id) => !Number.isSafeInteger(id) || id < 1 || id > maxDudeId) ||
    new Set(dudeIds).size !== dudeIds.length
  ) {
    throw new CommerceDudeAssignmentError(
      'invalid-stored-assignment',
      'Stored figure assignment is invalid.',
      { boxAssetId },
    );
  }
  return dudeIds;
}

type AssignmentOptions = CommerceRepositoryContext & CommerceInventoryConfig & {
  randomInt: (maxExclusive: number) => number;
};

function storedDudeIds(args: CommerceInventoryConfig, boxAssetId: string, assignment: CommerceDocumentRecord): number[] {
  const { dudeIds } = assignment.data;
  const manifest = args.inventoryManifest;
  if (manifest && (!Array.isArray(dudeIds) ||
    dudeIds.some((id) => typeof id !== 'number' || !manifest.cardIds.includes(id)))) {
    throw new CommerceDudeAssignmentError('invalid-stored-assignment', 'Stored assignment is outside the approved inventory.', {
      boxAssetId,
    });
  }
  return normalizeCommerceDudeIds(dudeIds, args.itemsPerBox, args.maxDudeId, boxAssetId);
}

type InventoryDraw = Awaited<ReturnType<AssignmentOptions['repository']['getDudeDraw']>>;

async function pickForBox(args: AssignmentOptions, boxAssetId: string, inventory: InventoryDraw): Promise<number[]> {
  if (inventory.remaining < args.itemsPerBox) {
    throw new CommerceDudeAssignmentError('pool-exhausted', 'No figures remaining to assign.', {
      boxAssetId, poolLen: inventory.remaining, required: args.itemsPerBox,
    });
  }
  try {
    return await inventory.pick(args.randomInt);
  } catch (error) {
    if (!(error instanceof DudeAssignmentPoolExhaustedError)) throw error;
    throw new CommerceDudeAssignmentError('pool-exhausted', error.message, {
      boxAssetId,
      bucket: error.bucket,
      candidatesChecked: error.candidatesChecked,
      chosen: await inventory.resolve(error.chosen),
      poolLen: error.poolLen,
      staleAssigned: error.staleAssigned,
    });
  }
}

export async function planCommerceDudeAssignments(
  transaction: CommerceUnitOfWork,
  args: AssignmentOptions,
  boxAssetIds: readonly string[],
) {
  const keys = boxAssetIds.map(id => commerceKeys.boxAssignment(args.dropId, id));
  const stored = await transaction.getMany(keys, args.signal);
  const assignments = keys.map((key, index) => {
    const existing = stored[index];
    return { key, existing, dudeIds: existing ? storedDudeIds(args, key.documentId, existing) : [] };
  });
  const fresh = assignments.filter(assignment => !assignment.existing);
  const inventory = fresh.length ? await args.repository.getDudeDraw(args, args.signal) : undefined;
  if (inventory) {
    try {
      const positions: number[] = [];
      for (const assignment of fresh) {
        args.signal.throwIfAborted();
        positions.push(...await pickForBox(args, assignment.key.documentId, inventory));
      }
      const ids = await inventory.resolve(positions);
      for (const [index, assignment] of fresh.entries()) {
        assignment.dudeIds = ids.slice(index * args.itemsPerBox, (index + 1) * args.itemsPerBox);
      }
    } catch (error) {
      if (!(error instanceof CommerceDudeAssignmentError) || error.code !== 'pool-exhausted') throw error;
      args.signal.throwIfAborted();
      const missing = fresh.map(assignment => assignment.key);
      const assigned = missing.length === 1
        ? await args.repository.get(missing[0])
        : (await args.repository.getMany(missing)).some(Boolean);
      args.signal.throwIfAborted();
      if (assigned) throw new CommerceWriteConflict();
      throw error;
    }
  }
  const figures = fresh.flatMap(({ key, dudeIds }) => dudeIds.map(dudeId => ({
    key: commerceKeys.dudeAssignment(args.dropId, String(dudeId)), dudeId, boxAssetId: key.documentId,
  })));
  return {
    assignments,
    async readSelected(extraKeys: readonly CommerceDocumentKey[] = []) {
      const records = await transaction.getMany([...figures.map(figure => figure.key), ...extraKeys], args.signal);
      if (records.slice(0, figures.length).some(Boolean)) throw new CommerceWriteConflict();
      return records.slice(figures.length);
    },
    async stage() {
      args.signal.throwIfAborted();
      if (!inventory) return;
      for (const { key, dudeId, boxAssetId } of figures) {
        await transaction.create(key, {
          assignedAt: commerceFieldValue.serverTimestamp(),
          boxAssetId, dudeId, inventoryGeneration: inventory.generation,
        });
      }
      for (const { key, dudeIds } of fresh) {
        await transaction.create(key, { createdAt: commerceFieldValue.serverTimestamp(), dudeIds });
      }
      args.signal.throwIfAborted();
    },
  };
}

export function assignCommerceDudes(args: AssignmentOptions & {
  boxAssetId: string;
  sleep?: CommerceRetrySleep;
}): Promise<CommerceDudeAssignmentResult> {
  return runCommerceTransaction(args, async transaction => {
    const plan = await planCommerceDudeAssignments(transaction, args, [args.boxAssetId]);
    await plan.readSelected();
    await plan.stage();
    const [{ dudeIds, existing }] = plan.assignments;
    return { dudeIds, outcome: existing ? 'existing' : 'created' };
  }, { sleep: args.sleep });
}
