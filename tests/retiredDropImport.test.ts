import { SOLANA_LEGACY_RESTORATION_ADMIN, SOLANA_LEGACY_RETIREMENT_SIGNATURE } from '../scripts/shared/retiredDropImport.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { PublicKey, SystemProgram } from '@solana/web3.js';
import { SOLANA_LEGACY_RESTORATION_SPECS, SOLANA_SHARED_MINTER_PROGRAM } from '../shared/solanaLegacyRestoration.ts';
import { buildImportRetiredDropInstruction, isAbsentOrEmptySystemAccount } from '../scripts/shared/retiredDropImport.ts';

test('only absent or empty non-executable System-owned accounts qualify as uninitialized', () => {
  const stub = { owner: SystemProgram.programId, data: Buffer.alloc(0), lamports: 1_000_000, executable: false, rentEpoch: 0 };
  assert.equal(isAbsentOrEmptySystemAccount(null), true);
  assert.equal(isAbsentOrEmptySystemAccount(stub), true);
  for (const invalid of [
    { ...stub, owner: new PublicKey(SOLANA_SHARED_MINTER_PROGRAM) },
    { ...stub, data: Buffer.from([0]) },
    { ...stub, executable: true },
  ]) assert.equal(isAbsentOrEmptySystemAccount(invalid), false);
});

test('retired imports bind the two preserved sources to deterministic shared configs', () => {
  const retirement = JSON.parse(readFileSync(new URL('../releases/solana-legacy-retirement-2026-12-11/retirement.json', import.meta.url), 'utf8'));
  assert.equal(retirement.status, 'completed');
  assert.equal(retirement.signature, SOLANA_LEGACY_RETIREMENT_SIGNATURE);
  for (const spec of SOLANA_LEGACY_RESTORATION_SPECS) {
    const recorded = retirement.drops.find((drop: { dropId: string }) => drop.dropId === spec.dropId);
    assert.equal(recorded.legacyProgram, spec.legacyProgramId);
    assert.equal(recorded.retainedConfig, spec.legacyConfig);
    assert.equal(recorded.collection, spec.collection);
    assert.equal(recorded.receiptTree, spec.tree);
    const seed = createHash('sha256').update(spec.dropId).digest();
    assert.equal(seed.toString('hex'), spec.dropSeed);
    assert.equal(PublicKey.findProgramAddressSync([Buffer.from('config'), seed], new PublicKey(SOLANA_SHARED_MINTER_PROGRAM))[0].toBase58(), spec.sharedConfig);
  }
});

test('retired import instruction writes only its new config and the retained admin', () => {
  for (const spec of SOLANA_LEGACY_RESTORATION_SPECS) {
    const ix = buildImportRetiredDropInstruction(spec);
    assert.equal(ix.programId.toBase58(), SOLANA_SHARED_MINTER_PROGRAM);
    assert.deepEqual(ix.keys.map((entry) => entry.pubkey.toBase58()), [spec.sharedConfig, SOLANA_LEGACY_RESTORATION_ADMIN, spec.legacyConfig, spec.collection, SystemProgram.programId.toBase58()]);
    assert.deepEqual(ix.keys.filter((entry) => entry.isWritable).map((entry) => entry.pubkey.toBase58()), [spec.sharedConfig, SOLANA_LEGACY_RESTORATION_ADMIN]);
    assert.deepEqual(ix.keys.filter((entry) => entry.isSigner).map((entry) => entry.pubkey.toBase58()), [SOLANA_LEGACY_RESTORATION_ADMIN]);
    assert.equal(ix.data.length, 9);
    assert.equal(ix.data[8], spec.selector);
    assert(ix.data.subarray(0, 8).equals(createHash('sha256').update('global:import_retired_drop').digest().subarray(0, 8)));
  }
});

test('retired import builder rejects source substitution and counter or metadata changes', () => {
  const [lsb, poncho] = SOLANA_LEGACY_RESTORATION_SPECS;
  for (const changed of [
    { ...lsb, legacyConfig: poncho.legacyConfig },
    { ...lsb, legacyProgramId: poncho.legacyProgramId },
    { ...lsb, collection: poncho.collection },
    { ...lsb, sharedConfig: poncho.sharedConfig },
    { ...lsb, maxSupply: lsb.maxSupply + 1 },
    { ...lsb, metadataBase: 'https://example.com/metadata' },
  ]) assert.throws(() => buildImportRetiredDropInstruction(changed), /reviewed source/);
  assert.throws(() => buildImportRetiredDropInstruction(lsb, SystemProgram.programId.toBase58()), /existing admin/);
});
