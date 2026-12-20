import type { PackStatusBreakdown } from '../types';
import { normalizeDropId } from '../config/deployment';
import { fetchPackStatus } from '../lib/shopApi';

export type ShopApiClientDependencies = {
  fetchPackStatus: typeof fetchPackStatus;
};

export function createShopApiClient(
  dependencies: ShopApiClientDependencies = { fetchPackStatus },
) {
  async function getDropPackStatus(dropId: string): Promise<PackStatusBreakdown | null> {
    const normalizedDropId = normalizeDropId(dropId);
    if (!normalizedDropId) throw new Error('dropId is required');
    return dependencies.fetchPackStatus(normalizedDropId);
  }

  return { getDropPackStatus };
}

export const { getDropPackStatus } = createShopApiClient();
