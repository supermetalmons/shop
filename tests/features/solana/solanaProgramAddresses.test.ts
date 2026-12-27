import assert from 'node:assert/strict';
import test from 'node:test';
import { PublicKey } from '@solana/web3.js';
import { SOLANA_GENESIS_HASHES } from '../../../shared/solanaGenesis.ts';
import {
  BUBBLEGUM_PROGRAM_ADDRESS,
  MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS,
  MPL_CORE_CPI_SIGNER_ADDRESS,
  MPL_CORE_PROGRAM_ADDRESS,
  MPL_NOOP_PROGRAM_ADDRESS,
  SPL_NOOP_PROGRAM_ADDRESS,
} from '../../../shared/solanaProgramAddresses.ts';

test('genesis hashes pin the two supported Solana networks', () => {
  assert.deepEqual(SOLANA_GENESIS_HASHES, {
    devnet: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
    'mainnet-beta': '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  });
  assert.ok(Object.isFrozen(SOLANA_GENESIS_HASHES));
});

test('canonical Solana program addresses are valid public keys', () => {
  for (const address of [
    MPL_CORE_PROGRAM_ADDRESS,
    MPL_NOOP_PROGRAM_ADDRESS,
    SPL_NOOP_PROGRAM_ADDRESS,
    MPL_ACCOUNT_COMPRESSION_PROGRAM_ADDRESS,
    BUBBLEGUM_PROGRAM_ADDRESS,
    MPL_CORE_CPI_SIGNER_ADDRESS,
  ]) {
    assert.equal(new PublicKey(address).toBase58(), address);
  }
});

test('SPL and Metaplex Noop addresses remain distinct canonical programs', () => {
  assert.equal(
    SPL_NOOP_PROGRAM_ADDRESS,
    'noopb9bkMVfRPU8AsbpTUg8AQkHtKwMYZiFUjNRtMmV',
  );
  assert.equal(
    MPL_NOOP_PROGRAM_ADDRESS,
    'mnoopTCrg4p8ry25e4bcWA9XZjbNjMTfgYVGGEdRsf3',
  );
  assert.notEqual(SPL_NOOP_PROGRAM_ADDRESS, MPL_NOOP_PROGRAM_ADDRESS);
});
