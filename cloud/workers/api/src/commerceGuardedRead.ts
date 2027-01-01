import type { CommerceSqlQuery } from './commerceQueries.js';
import { executeCommerceD1Batch } from './commerceD1Batch.js';
import { authorityStatement, reportCommerceReadFailure, requireCommerceAuthority, unavailableCommerce } from './commerceRepositorySupport.js';

export async function executeGuardedCommerceRead(
  db: D1Database,
  query: CommerceSqlQuery | (() => D1PreparedStatement),
  options: { allowPaused?: boolean; requireMeta?: boolean } = {},
): Promise<D1Result<Record<string, unknown>>> {
  const [authority, data] = await executeCommerceD1Batch(db, () => [
    authorityStatement(db),
    typeof query === 'function' ? query() : db.prepare(query.sql).bind(...query.bindings),
  ], {
    invalidResult: unavailableCommerce,
    requireMeta: options.requireMeta ?? true,
    mapBatchError: (cause) => {
      reportCommerceReadFailure(cause);
      return unavailableCommerce(cause);
    },
  });
  requireCommerceAuthority(authority, options.allowPaused);
  return data;
}
