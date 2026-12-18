import { shopDropById } from '../../../../shared/shopDomain.js';
import { isPackStatusSupportedDropId } from '../../../../shared/packStatus.js';
import { readD1PackStatus } from './d1PackStatus.js';
import { publicJsonResponse, type WorkerDependencies } from './publicRouteSupport.js';

export function packStatusDropIdFromPathname(pathname: string): string | null | undefined {
  if (pathname !== '/pack-status' && !pathname.startsWith('/pack-status/')) return undefined;
  const match = pathname.match(/^\/pack-status\/([^/]+)$/);
  const dropId = match?.[1] || '';
  const drop = shopDropById(dropId);
  return isPackStatusSupportedDropId(dropId) && drop?.solanaCluster === 'mainnet-beta' ? dropId : null;
}

export async function handlePackStatus(
  dropId: string,
  env: Pick<Env, 'DATA_DB'>,
  dependencies: Pick<WorkerDependencies, 'log'>,
): Promise<Response> {
  try {
    if (typeof env.DATA_DB?.prepare !== 'function') throw new Error('pack_status_data_db_not_configured');
    const packStatus = await readD1PackStatus(env.DATA_DB, dropId);
    if (!packStatus) throw new Error('pack_status_d1_row_missing');
    return publicJsonResponse({ ok: true, packStatus }, 200);
  } catch (error) {
    dependencies.log({
      event: 'pack_status_d1_unavailable',
      dropId,
      error: error instanceof Error ? { name: error.name, message: error.message } : { name: 'UnknownError' },
    });
    return publicJsonResponse({ ok: false, error: 'provider-unavailable' }, 502);
  }
}
