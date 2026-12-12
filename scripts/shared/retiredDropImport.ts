import { createHash } from 'node:crypto';
import { PublicKey, SystemProgram, TransactionInstruction, type AccountInfo } from '@solana/web3.js';
import { SOLANA_LEGACY_RESTORATION_SPECS, SOLANA_SHARED_MINTER_PROGRAM, type SolanaLegacyRestorationSpec } from '../../shared/solanaLegacyRestoration.ts';

export const SOLANA_LEGACY_RESTORATION_ADMIN = 'kPG2L5zuxqNkvWvJNptbkqnPhk4nGjnGp7jwDFZPQgx';
export const SOLANA_LEGACY_RETIREMENT_SIGNATURE = '5CmEQJ9s8djMyhnUi548jUsfrKjoLkZAuvsweGeHxgDtnjZxJkY9a39ur3CoWgo4xeoMB1g1S2J1PRtP9TLAKWvy';

export function isAbsentOrEmptySystemAccount(account: Pick<AccountInfo<Buffer>, 'owner' | 'data' | 'executable'> | null): boolean {
  return account === null || (!account.executable && account.owner.equals(SystemProgram.programId) && account.data.length === 0);
}

export function buildImportRetiredDropInstruction(
  spec: SolanaLegacyRestorationSpec,
  admin = SOLANA_LEGACY_RESTORATION_ADMIN,
): TransactionInstruction {
  const canonical = SOLANA_LEGACY_RESTORATION_SPECS.find((candidate) => candidate.selector === spec.selector);
  if (!canonical || Object.keys(canonical).some((key) => canonical[key as keyof SolanaLegacyRestorationSpec] !== spec[key as keyof SolanaLegacyRestorationSpec]) || admin !== SOLANA_LEGACY_RESTORATION_ADMIN) {
    throw new Error('Retired-drop import must match a reviewed source and its existing admin.');
  }
  const programId = new PublicKey(SOLANA_SHARED_MINTER_PROGRAM);
  const config = PublicKey.findProgramAddressSync([Buffer.from('config'), createHash('sha256').update(spec.dropId).digest()], programId)[0];
  if (config.toBase58() !== spec.sharedConfig) throw new Error('Retired-drop shared config derivation differs.');
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: config, isSigner: false, isWritable: true },
      { pubkey: new PublicKey(admin), isSigner: true, isWritable: true },
      { pubkey: new PublicKey(spec.legacyConfig), isSigner: false, isWritable: false },
      { pubkey: new PublicKey(spec.collection), isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: Buffer.concat([createHash('sha256').update('global:import_retired_drop').digest().subarray(0, 8), Buffer.from([spec.selector])]),
  });
}
