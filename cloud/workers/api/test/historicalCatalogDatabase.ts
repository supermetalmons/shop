import assert from 'node:assert/strict';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { TestContext } from 'node:test';
import type { EthereumRevealDeployment } from '../../../../shared/ethereum/revealDeployment.ts';
import type { RevealSql } from '../src/ethereumRevealStore.ts';
import { HistoricalRevealStore } from './historicalCatalogFixture.ts';

export function historicalCatalogDatabase(t: TestContext, deployment: EthereumRevealDeployment, seedInventory = true) {
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  database.exec('PRAGMA foreign_keys=ON');
  const statements = new Map<string, StatementSync>();
  let failSql: string | undefined;
  let observed: Array<{ query: string; bindings: number }> | undefined;
  const sql: RevealSql = { exec(query, ...bindings) {
    if (failSql && query.includes(failSql)) throw new Error('injected failure');
    observed?.push({ query, bindings: bindings.length });
    let statement = statements.get(query);
    if (!statement) statements.set(query, statement = database.prepare(query));
    const rows = statement.all(...bindings.map(value => value instanceof ArrayBuffer ? new Uint8Array(value) : value));
    return { toArray: () => rows as never[] };
  } };
  const transaction = <T>(action: () => T): T => {
    database.exec('BEGIN IMMEDIATE');
    try { const result = action(); database.exec('COMMIT'); return result; }
    catch (error) { database.exec('ROLLBACK'); throw error; }
  };
  const random: number[] = [];
  const open = () => new HistoricalRevealStore(sql, transaction, maximum => {
    const value = random.shift() ?? 0;
    assert.ok(value >= 0 && value < maximum);
    return value;
  });
  const store = open();
  store.configure(deployment);
  if (seedInventory) while (!store.initializeChunk()) {}
  return { database, sql, store, deployment, random, open, fail: (fragment?: string) => { failSql = fragment; },
    observe: <T>(action: () => T) => {
      const queries: Array<{ query: string; bindings: number }> = [];
      observed = queries;
      try { return { value: action(), queries }; } finally { observed = undefined; }
    } };
}
