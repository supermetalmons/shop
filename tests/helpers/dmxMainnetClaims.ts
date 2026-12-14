import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'node:test';
import { createMainnetClaimLinks } from '../../scripts/tarot/mainnetClaims.ts';

export const manifestName = 'claim-links.private.json';
export const csvName = 'claim-links.private.csv';
export const binding = { contractAddress: '0x' + '34'.repeat(20), deploymentBlock: 100, transactionHash: '0x' + 'c'.repeat(64) };

export function repository(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'dmx-mainnet-claims-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet', root]);
  writeFileSync(join(root, '.gitignore'), '.operations/\n');
  return { root, directory: join(root, '.operations', 'mainnet-claims') };
}

export function bundle(t: TestContext) {
  const fixture = repository(t);
  return { ...fixture, manifest: createMainnetClaimLinks(fixture.directory, fixture.root) };
}

export function database(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys=ON');
  for (const name of ['0014_tarot_claim_codes.sql', '0015_dmx_mainnet_claim_staging.sql', '0016_dmx_mainnet_bound_claim_codes.sql']) {
    db.exec(readFileSync(new URL(`../../cloud/workers/api/ops-migrations/${name}`, import.meta.url), 'utf8'));
  }
  db.prepare('INSERT INTO tarot_claim_codes VALUES (11155111, ?, 1, ?, 123, NULL)')
    .run(`0x${'12'.repeat(20)}`, 'a'.repeat(64));
  const queries: string[] = [];
  const commands: string[] = [];
  const adapter = {
    query(sql: string): Record<string, unknown>[] {
      queries.push(sql);
      return db.prepare(sql).all();
    },
    executeCommand(sql: string): Record<string, unknown>[][] {
      commands.push(sql);
      return sql.split(';').map(statement => statement.trim()).filter(Boolean)
        .map(statement => db.prepare(statement).all());
    },
  };
  const batches = () => db.prepare('SELECT * FROM dmx_mainnet_claim_batches ORDER BY batch_id').all();
  const credentials = () => db.prepare('SELECT * FROM dmx_mainnet_claim_codes ORDER BY batch_id, token_id').all();
  const boundCredentials = () => db.prepare('SELECT * FROM dmx_mainnet_bound_claim_codes ORDER BY batch_id, token_id').all();
  const sepolia = () => db.prepare('SELECT * FROM tarot_claim_codes ORDER BY token_id').all();
  return { db, adapter, queries, commands, batches, credentials, boundCredentials, sepolia };
}
